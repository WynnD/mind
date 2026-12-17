import { describe, expect, test } from "bun:test";
import { MindStore } from "../src/db/store";
import type { Edge, GraphState, Insight, MindNode, Suggestion } from "../src/db/types";
import type { LlmClient } from "../src/llm/client";
import {
  INSIGHTS_DISCOVER_SYSTEM_PROMPT,
  INSIGHTS_DRAFT_SYSTEM_PROMPT,
  SUGGESTIONS_GENERATE_SYSTEM_PROMPT,
} from "../src/llm/prompts";
import { CaptureService, computePlacement } from "../src/services/capture";
import {
  InsightService,
  type InsightServiceHandle,
} from "../src/services/insights";
import {
  SuggestionNotFoundError,
  SuggestionService,
  SuggestionValidationError,
  type SuggestionServiceHandle,
} from "../src/services/suggestions";
import { createApp, type AppHandler } from "../src/server";

interface LlmCall {
  systemPrompt: string;
  userPrompt: string;
  tier?: "fast" | "thinking";
  maxTokens?: number;
}

function scriptedLlm(responses: string[]): { llm: LlmClient; calls: LlmCall[] } {
  const calls: LlmCall[] = [];
  const llm: LlmClient = {
    async chatJson(systemPrompt, userPrompt, opts) {
      calls.push({
        systemPrompt,
        userPrompt,
        ...(opts?.tier !== undefined ? { tier: opts.tier } : {}),
        ...(opts?.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
      });
      const response = responses[Math.min(calls.length - 1, responses.length - 1)];
      if (response === undefined) throw new Error("scriptedLlm: no response scripted");
      return response;
    },
  };
  return { llm, calls };
}

function offlineLlm(): LlmClient {
  return {
    async chatJson() {
      throw new Error("offline test");
    },
  };
}

async function failureOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof Error) return err;
    throw new Error(`Non-Error rejection: ${String(err)}`);
  }
  throw new Error("Expected the promise to reject, but it resolved");
}

function request(
  app: AppHandler,
  method: string,
  path: string,
  options?: { body?: unknown; headers?: Record<string, string> },
): Promise<Response> {
  const hasBody = options?.body !== undefined;
  return app(
    new Request(`http://mind.local${path}`, {
      method,
      headers: {
        ...(hasBody ? { "Content-Type": "application/json" } : {}),
        ...options?.headers,
      },
      ...(hasBody ? { body: JSON.stringify(options?.body) } : {}),
    }),
  );
}

function harness(options?: {
  llm?: LlmClient;
  suggestionService?: SuggestionServiceHandle | null;
  insightService?: InsightServiceHandle | null;
  authPassword?: string;
}): { store: MindStore; app: AppHandler } {
  const store = new MindStore(":memory:");
  const llm = options?.llm ?? offlineLlm();
  const captureService = CaptureService(store, llm);
  const suggestionService =
    options?.suggestionService === null
      ? undefined
      : options?.suggestionService ?? SuggestionService(store, llm);
  const insightService = options?.insightService ?? undefined;
  const app = createApp({
    store,
    captureService,
    ...(suggestionService !== undefined ? { suggestionService } : {}),
    ...(insightService !== undefined ? { insightService } : {}),
    ...(options?.authPassword !== undefined ? { authPassword: options.authPassword } : {}),
  });
  return { store, app };
}

interface SeedBoard {
  a: MindNode;
  b: MindNode;
  c: MindNode;
  insight: Insight;
}

function seedBoard(store: MindStore): SeedBoard {
  const a = store.createNode({
    title: "Capture notes",
    body: "Capturing ideas quickly keeps momentum.",
    themes: ["Capture"],
    x: 0,
    y: 0,
  });
  const b = store.createNode({
    title: "Weekly synthesis",
    body: "Reviewing notes each week turns them into reusable insight.",
    themes: ["Review"],
    x: 320,
    y: 0,
  });
  const c = store.createNode({
    title: "Spaced repetition",
    body: "Revisiting material over time strengthens recall.",
    themes: ["Review"],
    x: 640,
    y: 0,
  });
  const insight = store.createInsight({
    title: "Capture needs review",
    narrative: "Capturing without a review habit loses value.",
    hypothesis: "Possibly due to no weekly trigger.",
    node_ids: [a.id, b.id],
    status: "saved",
    origin: "user",
  });
  return { a, b, c, insight };
}

describe("SuggestionService.generateSuggestions", () => {
  test("whole-board generation sends board, insights, hints, existing suggestions, and feedback, filters ids, dedupes titles, and snapshots", async () => {
    const store = new MindStore(":memory:");
    try {
      const seed = seedBoard(store);
      const existingPending = store.createSuggestion({
        title: "Existing pending angle",
        body: "pending body",
        node_ids: [seed.a.id],
      });
      const existingAccepted = store.createSuggestion({
        kind: "experiment",
        title: "Accepted angle",
        body: "accepted body",
        node_ids: [seed.a.id, seed.b.id],
        insight_id: seed.insight.id,
        status: "accepted",
        decision_reason: "Fits my weekly review",
      });
      const existingRejected = store.createSuggestion({
        kind: "idea",
        title: "Rejected angle",
        body: "rejected body",
        node_ids: [seed.c.id],
        status: "rejected",
        decision_reason: "Too tool-focused",
      });

      const response = JSON.stringify({
        summary: "  Found grounded next steps  ",
        suggestions: [
          {
            kind: "connection",
            title: "  Link capture to review  ",
            body: "  Connect the capture habit to the weekly review.  ",
            rationale: "  Bridges the two clusters.  ",
            node_ids: [seed.a.id, "node_missing", seed.a.id, seed.b.id],
            insight_id: seed.insight.id,
          },
          {
            title: "  existing PENDING angle  ",
            body: "duplicate of existing suggestion",
            node_ids: [seed.b.id],
          },
          {
            kind: "idea",
            title: "link capture to review",
            body: "duplicate within the same response",
            node_ids: [seed.b.id],
          },
          {
            kind: "experiment",
            title: "Small review test",
            body: "Try a ten minute review.",
            rationale: "Low effort test.",
            node_ids: ["node_missing"],
            insight_id: "ins_hallucinated",
          },
          {
            kind: "question",
            title: "What triggers review?",
            body: "Ask when notes get revisited.",
            node_ids: [seed.c.id],
            insight_id: seed.insight.id,
          },
        ],
      });
      const { llm, calls } = scriptedLlm([response]);
      const service = SuggestionService(store, llm);
      expect(store.listSnapshots()).toHaveLength(0);

      const result = await service.generateSuggestions();
      expect(result.summary).toBe("Found grounded next steps");
      expect(result.skipped_duplicates).toBe(2);
      expect(result.created).toHaveLength(3);
      const created = result.created;
      expect(created[0]?.id.startsWith("sug_")).toBe(true);
      expect(created[0]?.kind).toBe("connection");
      expect(created[0]?.title).toBe("Link capture to review");
      expect(created[0]?.body).toBe("Connect the capture habit to the weekly review.");
      expect(created[0]?.rationale).toBe("Bridges the two clusters.");
      expect(created[0]?.node_ids).toEqual([seed.a.id, seed.b.id]);
      expect(created[0]?.insight_id).toBe(seed.insight.id);
      expect(created[0]?.status).toBe("pending");
      expect(created[0]?.decision_reason).toBeNull();
      expect(created[0]?.decided_at).toBeNull();
      expect(created[0]?.promoted_node_id).toBeNull();
      expect(created[1]?.kind).toBe("experiment");
      expect(created[1]?.title).toBe("Small review test");
      expect(created[1]?.node_ids).toEqual([]);
      expect(created[1]?.insight_id).toBeNull();
      expect(created[2]?.kind).toBe("question");
      expect(created[2]?.title).toBe("What triggers review?");
      expect(created[2]?.insight_id).toBe(seed.insight.id);

      expect(store.getSuggestion(created[0]!.id)).toEqual(created[0]);
      expect(store.getGraph().suggestions.map((item) => item.id)).toEqual(
        expect.arrayContaining([
          existingPending.id,
          existingAccepted.id,
          existingRejected.id,
          created[0]!.id,
          created[1]!.id,
          created[2]!.id,
        ]),
      );
      expect(store.getExportJson().suggestions.map((item) => item.id)).toEqual(
        expect.arrayContaining(created.map((item) => item.id)),
      );

      const snapshots = store.listSnapshots();
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]?.actor).toBe("llm_auto_add");
      expect(snapshots[0]?.summary).toBe("Found suggestions: Found grounded next steps");

      expect(calls).toHaveLength(1);
      expect(calls[0]?.systemPrompt).toBe(SUGGESTIONS_GENERATE_SYSTEM_PROMPT);
      expect(calls[0]?.tier).toBe("thinking");
      expect(calls[0]?.maxTokens).toBe(65536);
      const prompt = JSON.parse(calls[0]?.userPrompt ?? "{}") as {
        board: { nodes: Array<{ id: string }> };
        insights: Array<{ id: string }>;
        focus_insight: null;
        existing_suggestions: Array<{ id: string; status: string }>;
        user_feedback: Array<{
          kind: string;
          title: string;
          body: string;
          status: string;
          decision_reason: string;
          node_ids: string[];
          insight_id: string | null;
          decided_at: string | null;
        }>;
        structural_hints: {
          cross_cluster_bridges: unknown[];
          hub_nodes: unknown[];
          unlinked_cluster_pairs: unknown[];
        };
      };
      expect(prompt.board.nodes.map((node) => node.id).sort()).toEqual(
        [seed.a.id, seed.b.id, seed.c.id].sort(),
      );
      expect(prompt.insights.map((insight) => insight.id)).toContain(seed.insight.id);
      expect(prompt.focus_insight).toBeNull();
      expect(prompt.existing_suggestions.map((item) => item.id).sort()).toEqual(
        [existingPending.id, existingAccepted.id, existingRejected.id].sort(),
      );
      expect(prompt.existing_suggestions.map((item) => item.status).sort()).toEqual([
        "accepted",
        "pending",
        "rejected",
      ]);
      expect(prompt.user_feedback).toHaveLength(2);
      expect(prompt.user_feedback).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "experiment",
            title: "Accepted angle",
            status: "accepted",
            decision_reason: "Fits my weekly review",
            node_ids: [seed.a.id, seed.b.id],
            insight_id: seed.insight.id,
          }),
          expect.objectContaining({
            kind: "idea",
            title: "Rejected angle",
            status: "rejected",
            decision_reason: "Too tool-focused",
            node_ids: [seed.c.id],
            insight_id: null,
          }),
        ]),
      );
      expect(prompt.structural_hints.cross_cluster_bridges).toEqual([]);
      expect(prompt.structural_hints.hub_nodes).toHaveLength(3);
      expect(prompt.structural_hints.unlinked_cluster_pairs).toEqual([]);
      expect(SUGGESTIONS_GENERATE_SYSTEM_PROMPT).toContain("decision_reason");
      expect(SUGGESTIONS_GENERATE_SYSTEM_PROMPT).toContain("existing_suggestions");
      expect(SUGGESTIONS_GENERATE_SYSTEM_PROMPT).toContain("focus_insight");
      expect(SUGGESTIONS_GENERATE_SYSTEM_PROMPT).toContain("NEVER narrate in third person");
    } finally {
      store.close();
    }
  });

  test("insight-focused generation sets focus_insight, validates or defaults insight_id, and skips snapshots when nothing is created", async () => {
    const store = new MindStore(":memory:");
    try {
      const emptyLlm = scriptedLlm(["unused"]);
      const emptyService = SuggestionService(store, emptyLlm.llm);
      const emptyError = await failureOf(emptyService.generateSuggestions());
      expect(emptyError).toBeInstanceOf(SuggestionValidationError);
      expect(emptyError.message).toBe("Add at least one card before generating suggestions");
      expect(emptyLlm.calls).toHaveLength(0);

      const seed = seedBoard(store);
      const focusedResponses = [
        JSON.stringify({
          summary: "Suggestions focused on the insight",
          suggestions: [
            {
              kind: "question",
              title: "Focus question without id",
              body: "Does this insight hold across other cards?",
              node_ids: [seed.a.id],
            },
            {
              kind: "experiment",
              title: "Focus experiment with hallucinated id",
              body: "Test the insight on a small review habit.",
              node_ids: [],
              insight_id: "ins_missing",
            },
            {
              kind: "idea",
              title: "Focus idea with explicit insight",
              body: "Extend the insight to spaced repetition.",
              node_ids: [seed.b.id],
              insight_id: seed.insight.id,
            },
          ],
        }),
        JSON.stringify({
          summary: "Only repeats",
          suggestions: [
            {
              kind: "question",
              title: "focus question WITHOUT id",
              body: "duplicate",
              node_ids: [],
            },
          ],
        }),
        "{not json",
      ];
      const focusedLlm = scriptedLlm(focusedResponses);
      const focusedService = SuggestionService(store, focusedLlm.llm);

      const missingInsightError = await failureOf(
        focusedService.generateSuggestions({ insightId: "ins_missing" }),
      );
      expect(missingInsightError).toBeInstanceOf(SuggestionNotFoundError);
      expect(missingInsightError.message).toBe("Insight not found: ins_missing");
      expect(focusedLlm.calls).toHaveLength(0);

      const focused = await focusedService.generateSuggestions({ insightId: seed.insight.id });
      expect(focused.summary).toBe("Suggestions focused on the insight");
      expect(focused.skipped_duplicates).toBe(0);
      expect(focused.created).toHaveLength(3);
      expect(focused.created[0]?.insight_id).toBe(seed.insight.id);
      expect(focused.created[1]?.insight_id).toBe(seed.insight.id);
      expect(focused.created[2]?.insight_id).toBe(seed.insight.id);
      expect(store.listSnapshots()).toHaveLength(1);

      expect(focusedLlm.calls).toHaveLength(1);
      expect(focusedLlm.calls[0]?.systemPrompt).toBe(SUGGESTIONS_GENERATE_SYSTEM_PROMPT);
      const prompt = JSON.parse(focusedLlm.calls[0]?.userPrompt ?? "{}") as {
        focus_insight: { id: string } | null;
        existing_suggestions: Array<{ id: string }>;
      };
      expect(prompt.focus_insight?.id).toBe(seed.insight.id);
      expect(prompt.existing_suggestions).toEqual([]);

      const repeated = await focusedService.generateSuggestions({ insightId: seed.insight.id });
      expect(repeated.summary).toBe("Only repeats");
      expect(repeated.created).toEqual([]);
      expect(repeated.skipped_duplicates).toBe(1);
      expect(store.listSnapshots()).toHaveLength(1);
      expect(focusedLlm.calls).toHaveLength(2);
      const repeatedPrompt = JSON.parse(focusedLlm.calls[1]?.userPrompt ?? "{}") as {
        focus_insight: { id: string } | null;
        existing_suggestions: Array<{ id: string }>;
      };
      expect(repeatedPrompt.focus_insight?.id).toBe(seed.insight.id);
      expect(repeatedPrompt.existing_suggestions.map((item) => item.id).sort()).toEqual(
        focused.created.map((item) => item.id).sort(),
      );

      const parseError = await failureOf(focusedService.generateSuggestions());
      expect(parseError.message).toContain("Suggestions generation response was invalid");
      expect(parseError).not.toBeInstanceOf(SuggestionValidationError);
    } finally {
      store.close();
    }
  });
});

describe("HTTP suggestions routes", () => {
  test("respond requires a non-empty reason, persists decisions, snapshots, and supports filtering, patching, and deleting", async () => {
    const h = harness();
    try {
      const seed = seedBoard(h.store);
      const pending1 = h.store.createSuggestion({
        kind: "connection",
        title: "Pending link",
        body: "Link two cards.",
        node_ids: [seed.a.id, seed.b.id],
        insight_id: seed.insight.id,
      });
      const pending2 = h.store.createSuggestion({
        kind: "experiment",
        title: "Pending test",
        body: "Try a small test.",
        node_ids: [seed.b.id, seed.c.id],
      });
      const pending3 = h.store.createSuggestion({
        kind: "question",
        title: "Needs reason",
        body: "Probe an assumption.",
        node_ids: [seed.c.id],
      });

      const accepted = await request(h.app, "POST", `/api/suggestions/${pending1.id}/respond`, {
        body: { status: "accepted", decision_reason: "  Fits my weekly review  " },
      });
      expect(accepted.status).toBe(200);
      const acceptedBody = (await accepted.json()) as {
        suggestion: Suggestion;
        graph: GraphState;
      };
      expect(acceptedBody.suggestion.status).toBe("accepted");
      expect(acceptedBody.suggestion.decision_reason).toBe("Fits my weekly review");
      expect(typeof acceptedBody.suggestion.decided_at).toBe("string");
      expect(acceptedBody.suggestion.decided_at!.length).toBeGreaterThan(0);
      expect(acceptedBody.graph.suggestions.find((item) => item.id === pending1.id)?.status).toBe(
        "accepted",
      );
      expect(h.store.listSnapshots()).toHaveLength(1);
      expect(h.store.listSnapshots()[0]?.actor).toBe("user");
      expect(h.store.listSnapshots()[0]?.summary).toBe("Accepted suggestion: Pending link");

      const rejected = await request(h.app, "POST", `/api/suggestions/${pending2.id}/respond`, {
        body: { status: "rejected", decision_reason: "  Already covered  " },
      });
      expect(rejected.status).toBe(200);
      const rejectedBody = (await rejected.json()) as {
        suggestion: Suggestion;
        graph: GraphState;
      };
      expect(rejectedBody.suggestion.status).toBe("rejected");
      expect(rejectedBody.suggestion.decision_reason).toBe("Already covered");
      expect(h.store.listSnapshots()).toHaveLength(2);
      expect(h.store.listSnapshots()[0]?.summary).toBe("Rejected suggestion: Pending test");

      const invalidRespondPayloads: unknown[] = [
        { status: "accepted", decision_reason: "   " },
        { status: "rejected", decision_reason: "" },
        { status: "accepted" },
        { status: "accepted", decision_reason: 42 },
      ];
      for (const payload of invalidRespondPayloads) {
        const response = await request(
          h.app,
          "POST",
          `/api/suggestions/${pending3.id}/respond`,
          { body: payload },
        );
        expect(response.status).toBe(400);
      }
      const invalidStatus = await request(h.app, "POST", `/api/suggestions/${pending3.id}/respond`, {
        body: { status: "pending", decision_reason: "reason" },
      });
      expect(invalidStatus.status).toBe(400);
      expect(await invalidStatus.json()).toEqual({ error: "status must be accepted or rejected" });

      const missingRespond = await request(h.app, "POST", "/api/suggestions/sug_missing/respond", {
        body: { status: "accepted", decision_reason: "reason" },
      });
      expect(missingRespond.status).toBe(404);
      expect(await missingRespond.json()).toEqual({ error: "Suggestion not found" });
      expect(h.store.getSuggestion(pending3.id)?.status).toBe("pending");
      expect(h.store.listSnapshots()).toHaveLength(2);

      const listSuggestions = async (path: string): Promise<Suggestion[]> => {
        const response = await request(h.app, "GET", path);
        expect(response.status).toBe(200);
        return (await response.json()) as Suggestion[];
      };
      expect((await listSuggestions("/api/suggestions")).map((item) => item.id)).toEqual([
        pending3.id,
        pending1.id,
        pending2.id,
      ]);
      expect((await listSuggestions("/api/suggestions?status=pending")).map((item) => item.id)).toEqual([
        pending3.id,
      ]);
      expect((await listSuggestions("/api/suggestions?status=accepted")).map((item) => item.id)).toEqual([
        pending1.id,
      ]);
      expect((await listSuggestions("/api/suggestions?status=rejected")).map((item) => item.id)).toEqual([
        pending2.id,
      ]);
      expect(
        (await listSuggestions(`/api/suggestions?insight_id=${encodeURIComponent(seed.insight.id)}`)).map(
          (item) => item.id,
        ),
      ).toEqual([pending1.id]);
      expect(
        (await listSuggestions(`/api/suggestions?node_id=${encodeURIComponent(seed.c.id)}`)).map(
          (item) => item.id,
        ),
      ).toEqual([pending3.id, pending2.id]);
      expect(
        (
          await listSuggestions(
            `/api/suggestions?status=rejected&node_id=${encodeURIComponent(seed.b.id)}`,
          )
        ).map((item) => item.id),
      ).toEqual([pending2.id]);
      const badStatus = await request(h.app, "GET", "/api/suggestions?status=bogus");
      expect(badStatus.status).toBe(400);
      expect(await badStatus.json()).toEqual({ error: "status must be pending, accepted, or rejected" });

      const patched = await request(h.app, "PATCH", `/api/suggestions/${pending1.id}`, {
        body: { decision_reason: "  Stronger reason  " },
      });
      expect(patched.status).toBe(200);
      const patchedBody = (await patched.json()) as {
        suggestion: Suggestion;
        graph: GraphState;
      };
      expect(patchedBody.suggestion.decision_reason).toBe("Stronger reason");
      expect(patchedBody.graph.suggestions.find((item) => item.id === pending1.id)?.decision_reason).toBe(
        "Stronger reason",
      );
      expect(h.store.listSnapshots()).toHaveLength(3);
      expect(h.store.listSnapshots()[0]?.summary).toBe("Updated suggestion: Pending link");

      const emptyPatch = await request(h.app, "PATCH", `/api/suggestions/${pending1.id}`, { body: {} });
      expect(emptyPatch.status).toBe(400);
      expect(await emptyPatch.json()).toEqual({ error: "No updatable fields provided" });
      const blankPatch = await request(h.app, "PATCH", `/api/suggestions/${pending1.id}`, {
        body: { decision_reason: "   " },
      });
      expect(blankPatch.status).toBe(400);
      const badTypePatch = await request(h.app, "PATCH", `/api/suggestions/${pending1.id}`, {
        body: { decision_reason: 123 },
      });
      expect(badTypePatch.status).toBe(400);
      const missingPatch = await request(h.app, "PATCH", "/api/suggestions/sug_missing", {
        body: { decision_reason: "updated" },
      });
      expect(missingPatch.status).toBe(404);
      expect(await missingPatch.json()).toEqual({ error: "Suggestion not found" });
      expect(h.store.listSnapshots()).toHaveLength(3);

      const deleted = await request(h.app, "DELETE", `/api/suggestions/${pending3.id}`);
      expect(deleted.status).toBe(200);
      const deletedBody = (await deleted.json()) as { ok: boolean; graph: GraphState };
      expect(deletedBody.ok).toBe(true);
      expect(deletedBody.graph.suggestions.map((item) => item.id)).not.toContain(pending3.id);
      expect(h.store.listSnapshots()).toHaveLength(4);
      expect(h.store.listSnapshots()[0]?.summary).toBe("Deleted suggestion: Needs reason");
      const missingDelete = await request(h.app, "DELETE", `/api/suggestions/${pending3.id}`);
      expect(missingDelete.status).toBe(404);
      expect(await missingDelete.json()).toEqual({ error: "Suggestion not found" });

      const exportResponse = await request(h.app, "GET", "/api/export.json");
      expect(exportResponse.status).toBe(200);
      const exported = (await exportResponse.json()) as { suggestions: Suggestion[] };
      expect(exported.suggestions.map((item) => item.id).sort()).toEqual(
        [pending1.id, pending2.id].sort(),
      );
      expect(exported.suggestions.find((item) => item.id === pending1.id)?.decision_reason).toBe(
        "Stronger reason",
      );
      const graphResponse = await request(h.app, "GET", "/api/graph");
      expect(graphResponse.status).toBe(200);
      const graph = (await graphResponse.json()) as GraphState;
      expect(graph.suggestions.map((item) => item.id).sort()).toEqual(
        [pending1.id, pending2.id].sort(),
      );
    } finally {
      h.store.close();
    }
  });

  test("generate endpoint maps validation, not-found, and upstream failures and wires whole-board and insight-focused calls", async () => {
    const unconfigured = harness({ suggestionService: null });
    try {
      const generateUnconfigured = await request(unconfigured.app, "POST", "/api/suggestions/generate");
      expect(generateUnconfigured.status).toBe(400);
      expect(await generateUnconfigured.json()).toEqual({
        error: "Suggestions service is not configured",
      });
      const promoteUnconfigured = await request(
        unconfigured.app,
        "POST",
        "/api/suggestions/sug_x/promote",
      );
      expect(promoteUnconfigured.status).toBe(400);
      expect(await promoteUnconfigured.json()).toEqual({
        error: "Suggestions service is not configured",
      });
      const listWithoutService = await request(unconfigured.app, "GET", "/api/suggestions");
      expect(listWithoutService.status).toBe(200);
      expect(await listWithoutService.json()).toEqual([]);
    } finally {
      unconfigured.store.close();
    }

    const store = new MindStore(":memory:");
    try {
      const emptyLlm = scriptedLlm(["unused"]);
      const emptyApp = createApp({
        store,
        captureService: CaptureService(store, emptyLlm.llm),
        suggestionService: SuggestionService(store, emptyLlm.llm),
      });
      const emptyGenerate = await request(emptyApp, "POST", "/api/suggestions/generate", { body: {} });
      expect(emptyGenerate.status).toBe(400);
      expect(await emptyGenerate.json()).toEqual({
        error: "Add at least one card before generating suggestions",
      });
      expect(emptyLlm.calls).toHaveLength(0);

      const seed = seedBoard(store);
      const scriptedTwo = scriptedLlm([
        JSON.stringify({
          summary: "HTTP suggestions",
          suggestions: [
            {
              kind: "idea",
              title: "HTTP idea",
              body: "Try it this week.",
              rationale: "Grounded in the board.",
              node_ids: [seed.a.id],
            },
          ],
        }),
        JSON.stringify({
          summary: "HTTP focused suggestions",
          suggestions: [
            {
              kind: "question",
              title: "HTTP focused question",
              body: "Does the insight extend to spaced repetition?",
              node_ids: [seed.c.id],
              insight_id: seed.insight.id,
            },
          ],
        }),
      ]);
      const focusedApp = createApp({
        store,
        captureService: CaptureService(store, scriptedTwo.llm),
        suggestionService: SuggestionService(store, scriptedTwo.llm),
      });
      const generated = await request(focusedApp, "POST", "/api/suggestions/generate", { body: {} });
      expect(generated.status).toBe(200);
      const generatedBody = (await generated.json()) as {
        summary: string;
        created: Suggestion[];
        skipped_duplicates: number;
        graph: GraphState;
      };
      expect(generatedBody.summary).toBe("HTTP suggestions");
      expect(generatedBody.skipped_duplicates).toBe(0);
      expect(generatedBody.created).toHaveLength(1);
      expect(generatedBody.graph.suggestions.map((item) => item.id)).toEqual(
        expect.arrayContaining(generatedBody.created.map((item) => item.id)),
      );
      expect(store.listSnapshots()[0]?.actor).toBe("llm_auto_add");
      expect(scriptedTwo.calls[0]?.tier).toBe("thinking");
      expect(scriptedTwo.calls[0]?.maxTokens).toBe(65536);

      const focusedGenerated = await request(focusedApp, "POST", "/api/suggestions/generate", {
        body: { insight_id: seed.insight.id },
      });
      expect(focusedGenerated.status).toBe(200);
      const focusedBody = (await focusedGenerated.json()) as {
        summary: string;
        created: Suggestion[];
        skipped_duplicates: number;
        graph: GraphState;
      };
      expect(focusedBody.summary).toBe("HTTP focused suggestions");
      expect(focusedBody.created[0]?.insight_id).toBe(seed.insight.id);
      const focusedPrompt = JSON.parse(scriptedTwo.calls[1]?.userPrompt ?? "{}") as {
        focus_insight: { id: string } | null;
      };
      expect(focusedPrompt.focus_insight?.id).toBe(seed.insight.id);
      expect(store.listSnapshots()).toHaveLength(2);

      const missingInsight = await request(focusedApp, "POST", "/api/suggestions/generate", {
        body: { insight_id: "ins_missing" },
      });
      expect(missingInsight.status).toBe(404);
      expect(await missingInsight.json()).toEqual({ error: "Insight not found: ins_missing" });
      const badInsightType = await request(focusedApp, "POST", "/api/suggestions/generate", {
        body: { insight_id: 123 },
      });
      expect(badInsightType.status).toBe(400);

      const failingStore = new MindStore(":memory:");
      try {
        seedBoard(failingStore);
        const failingApp = createApp({
          store: failingStore,
          captureService: CaptureService(failingStore, offlineLlm()),
          suggestionService: SuggestionService(failingStore, {
            async chatJson() {
              throw new Error("upstream down");
            },
          }),
        });
        const failed = await request(failingApp, "POST", "/api/suggestions/generate", { body: {} });
        expect(failed.status).toBe(502);
        expect(await failed.json()).toEqual({ error: "Generate suggestions failed: upstream down" });
      } finally {
        failingStore.close();
      }
    } finally {
      store.close();
    }
  });

  test("promote requires accepted status, creates a linked card with the user's reason, is idempotent, and honors overrides", async () => {
    const store = new MindStore(":memory:");
    try {
      const seed = seedBoard(store);
      const archived = store.createNode({ title: "Archived card", body: "old", x: 960, y: 0 });
      store.archiveNode(archived.id);

      const pending = store.createSuggestion({
        kind: "experiment",
        title: "Weekly review slot",
        body: "Block ten minutes for a weekly review.",
        node_ids: [archived.id, seed.a.id, seed.b.id],
      });
      const rejected = store.createSuggestion({
        kind: "idea",
        title: "Rejected card idea",
        body: "Not this direction.",
        status: "rejected",
        decision_reason: "Already covered",
        node_ids: [seed.a.id],
      });
      const accepted = store.createSuggestion({
        kind: "connection",
        title: "Weekly review habit",
        body: "Set a recurring review slot.",
        node_ids: [archived.id, seed.a.id, seed.b.id],
        insight_id: seed.insight.id,
        status: "accepted",
        decision_reason: "Fits my weekly workflow",
      });

      const llm = scriptedLlm([]).llm;
      const service = SuggestionService(store, llm);

      const pendingError = await failureOf(
        Promise.resolve().then(() => service.promoteSuggestion(pending.id)),
      );
      expect(pendingError).toBeInstanceOf(SuggestionValidationError);
      expect(pendingError.message).toBe(
        "Accept the suggestion with a reason before turning it into a card",
      );
      expect(() => service.promoteSuggestion(rejected.id)).toThrow(SuggestionValidationError);
      expect(() => service.promoteSuggestion("sug_missing")).toThrow(SuggestionNotFoundError);
      expect(() => service.promoteSuggestion("sug_missing")).toThrow(
        /Suggestion not found: sug_missing/,
      );

      const activeNodes = store.getGraph().nodes;
      const expectedPlacement = computePlacement({ near_node_id: seed.a.id }, activeNodes);
      const nodeCountBefore = activeNodes.length;
      const snapshotCountBefore = store.listSnapshots().length;
      const result = service.promoteSuggestion(accepted.id);
      expect(result.reused).toBe(false);
      expect(result.node.title).toBe("Weekly review habit");
      expect(result.node.body).toBe(
        "Set a recurring review slot.\n\nMy take: Fits my weekly workflow",
      );
      expect(result.node.meta).toEqual({
        from_suggestion_id: accepted.id,
        suggestion_kind: "connection",
      });
      expect(result.node.themes).toEqual([]);
      expect(result.node.cluster_id).toBeNull();
      expect([result.node.x, result.node.y]).toEqual([expectedPlacement.x, expectedPlacement.y]);
      expect(result.edges).toHaveLength(2);
      expect(result.edges.map((edge) => edge.to_node_id)).toEqual([seed.a.id, seed.b.id]);
      for (const edge of result.edges) {
        expect(edge.from_node_id).toBe(result.node.id);
        expect(edge.relation).toBe("supports");
        expect(edge.strength).toBe(2);
        expect(edge.reason).toBe("Promoted suggestion: Weekly review habit");
      }
      expect(result.suggestion.promoted_node_id).toBe(result.node.id);
      expect(result.suggestion.status).toBe("accepted");
      expect(store.getSuggestion(accepted.id)?.promoted_node_id).toBe(result.node.id);
      expect(store.getGraph().nodes).toHaveLength(nodeCountBefore + 1);
      expect(store.listSnapshots()).toHaveLength(snapshotCountBefore + 1);
      expect(store.listSnapshots()[0]?.actor).toBe("user");
      expect(store.listSnapshots()[0]?.summary).toBe("Promoted suggestion: Weekly review habit");

      const second = service.promoteSuggestion(accepted.id);
      expect(second.reused).toBe(true);
      expect(second.node.id).toBe(result.node.id);
      expect(second.edges).toEqual([]);
      expect(second.suggestion.promoted_node_id).toBe(result.node.id);
      expect(store.getGraph().nodes).toHaveLength(nodeCountBefore + 1);
      expect(store.listSnapshots()).toHaveLength(snapshotCountBefore + 1);

      const archivedPromoted = store.createNode({ title: "Old promoted card", body: "old", x: 1200, y: 0 });
      store.archiveNode(archivedPromoted.id);
      const acceptedWithArchivedPromotion = store.createSuggestion({
        title: "Repromote after archive",
        body: "Make a fresh card.",
        node_ids: [seed.c.id],
        status: "accepted",
        decision_reason: "Still useful",
        promoted_node_id: archivedPromoted.id,
      });
      const repromoted = service.promoteSuggestion(acceptedWithArchivedPromotion.id);
      expect(repromoted.reused).toBe(false);
      expect(repromoted.node.id).not.toBe(archivedPromoted.id);
      expect(repromoted.suggestion.promoted_node_id).toBe(repromoted.node.id);
      expect(repromoted.edges.map((edge) => edge.to_node_id)).toEqual([seed.c.id]);

      const overrideSuggestion = store.createSuggestion({
        title: "Override suggestion",
        body: "Default body.",
        node_ids: [seed.a.id],
        status: "accepted",
        decision_reason: "Useful reason",
      });
      const overridden = service.promoteSuggestion(overrideSuggestion.id, {
        title: "  Custom title  ",
        body: "  Custom body  ",
      });
      expect(overridden.node.title).toBe("Custom title");
      expect(overridden.node.body).toBe("Custom body");
      expect(overridden.edges[0]?.reason).toBe("Promoted suggestion: Custom title");

      const h = harness({ llm });
      try {
        const httpSeed = seedBoard(h.store);
        const httpPending = h.store.createSuggestion({
          title: "HTTP pending suggestion",
          body: "pending body",
          node_ids: [httpSeed.a.id],
        });
        const httpPendingPromote = await request(
          h.app,
          "POST",
          `/api/suggestions/${httpPending.id}/promote`,
          { body: {} },
        );
        expect(httpPendingPromote.status).toBe(400);
        expect(await httpPendingPromote.json()).toEqual({
          error: "Accept the suggestion with a reason before turning it into a card",
        });

        const httpAccepted = h.store.createSuggestion({
          title: "HTTP accepted suggestion",
          body: "HTTP accepted body.",
          node_ids: [httpSeed.b.id],
          status: "accepted",
          decision_reason: "HTTP reason",
        });
        const expectedHttpPlacement = computePlacement(
          { near_node_id: httpSeed.b.id },
          h.store.getGraph().nodes,
        );
        const promotedResponse = await request(
          h.app,
          "POST",
          `/api/suggestions/${httpAccepted.id}/promote`,
          { body: { title: "  Promoted HTTP Card  ", body: "  Custom HTTP body  " } },
        );
        expect(promotedResponse.status).toBe(201);
        const promotedBody = (await promotedResponse.json()) as {
          suggestion: Suggestion;
          node: MindNode;
          edges: Edge[];
          reused: boolean;
          graph: GraphState;
        };
        expect(promotedBody.reused).toBe(false);
        expect(promotedBody.node.title).toBe("Promoted HTTP Card");
        expect(promotedBody.node.body).toBe("Custom HTTP body");
        expect(promotedBody.node.meta).toEqual({
          from_suggestion_id: httpAccepted.id,
          suggestion_kind: "question",
        });
        expect([promotedBody.node.x, promotedBody.node.y]).toEqual([
          expectedHttpPlacement.x,
          expectedHttpPlacement.y,
        ]);
        expect(promotedBody.edges).toHaveLength(1);
        expect(promotedBody.edges[0]?.to_node_id).toBe(httpSeed.b.id);
        expect(promotedBody.edges[0]?.relation).toBe("supports");
        expect(promotedBody.edges[0]?.strength).toBe(2);
        expect(promotedBody.suggestion.promoted_node_id).toBe(promotedBody.node.id);
        expect(promotedBody.graph.suggestions.find((item) => item.id === httpAccepted.id)?.promoted_node_id).toBe(
          promotedBody.node.id,
        );
        expect(h.store.listSnapshots()).toHaveLength(1);
        expect(h.store.listSnapshots()[0]?.summary).toBe("Promoted suggestion: Promoted HTTP Card");

        const repeatedResponse = await request(
          h.app,
          "POST",
          `/api/suggestions/${httpAccepted.id}/promote`,
        );
        expect(repeatedResponse.status).toBe(200);
        const repeatedBody = (await repeatedResponse.json()) as {
          suggestion: Suggestion;
          node: MindNode;
          edges: Edge[];
          reused: boolean;
          graph: GraphState;
        };
        expect(repeatedBody.reused).toBe(true);
        expect(repeatedBody.node.id).toBe(promotedBody.node.id);
        expect(repeatedBody.edges).toEqual([]);
        expect(h.store.listSnapshots()).toHaveLength(1);

        const missingPromote = await request(h.app, "POST", "/api/suggestions/sug_missing/promote", {
          body: {},
        });
        expect(missingPromote.status).toBe(404);
        expect(await missingPromote.json()).toEqual({ error: "Suggestion not found: sug_missing" });

        const badTitle = await request(
          h.app,
          "POST",
          `/api/suggestions/${httpAccepted.id}/promote`,
          { body: { title: 123 } },
        );
        expect(badTitle.status).toBe(400);
      } finally {
        h.store.close();
      }
    } finally {
      store.close();
    }
  });

  test("discoverInsights and draftInsight prompts carry the exact past accept/reject feedback entries", async () => {
    const store = new MindStore(":memory:");
    try {
      const seed = seedBoard(store);
      const acceptPending = store.createSuggestion({
        kind: "experiment",
        title: "Review trigger experiment",
        body: "Try a weekly review slot.",
        node_ids: [seed.a.id, seed.b.id],
        insight_id: seed.insight.id,
      });
      const rejectPending = store.createSuggestion({
        kind: "idea",
        title: "New capture tool",
        body: "Switch to another capture app.",
        node_ids: [seed.c.id],
      });
      store.respondToSuggestion(acceptPending.id, {
        status: "accepted",
        decision_reason: "Fits my weekly review habit",
      });
      store.respondToSuggestion(rejectPending.id, {
        status: "rejected",
        decision_reason: "I already settled on my workflow",
      });
      const expectedFeedback = store.listSuggestionFeedback(30);
      expect(expectedFeedback).toHaveLength(2);

      const responses = [
        JSON.stringify({
          summary: "Found a review pattern",
          insights: [
            {
              title: "Review pattern",
              narrative: "Capture becomes useful when reviewed weekly.",
              hypothesis: "Possibly due to a weekly trigger.",
              node_ids: [seed.a.id, seed.b.id],
            },
          ],
        }),
        JSON.stringify({
          title: "Draft review insight",
          narrative: "Capturing needs a review trigger.",
          hypothesis: "Could a weekly slot fix it?",
          node_ids: [seed.a.id, seed.b.id],
        }),
      ];
      const { llm, calls } = scriptedLlm(responses);
      const service = InsightService(store, llm);

      await service.discoverInsights();
      await service.draftInsight([seed.a.id, seed.b.id]);

      expect(calls).toHaveLength(2);
      expect(calls[0]?.systemPrompt).toBe(INSIGHTS_DISCOVER_SYSTEM_PROMPT);
      expect(calls[1]?.systemPrompt).toBe(INSIGHTS_DRAFT_SYSTEM_PROMPT);
      expect(calls[0]?.tier).toBe("thinking");
      expect(calls[1]?.tier).toBe("thinking");
      expect(calls[0]?.maxTokens).toBe(65536);
      expect(calls[1]?.maxTokens).toBe(65536);
      const discoverPrompt = JSON.parse(calls[0]?.userPrompt ?? "{}") as {
        user_feedback: unknown;
      };
      const draftPrompt = JSON.parse(calls[1]?.userPrompt ?? "{}") as { user_feedback: unknown };
      expect(discoverPrompt.user_feedback).toEqual(expectedFeedback);
      expect(draftPrompt.user_feedback).toEqual(expectedFeedback);
      expect(discoverPrompt.user_feedback).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "experiment",
            title: "Review trigger experiment",
            status: "accepted",
            decision_reason: "Fits my weekly review habit",
            node_ids: [seed.a.id, seed.b.id],
            insight_id: seed.insight.id,
          }),
          expect.objectContaining({
            kind: "idea",
            title: "New capture tool",
            status: "rejected",
            decision_reason: "I already settled on my workflow",
            node_ids: [seed.c.id],
            insight_id: null,
          }),
        ]),
      );
      const feedbackRule =
        "Use user_feedback (past accepted/rejected suggestions and their reasons) to sharpen your framing, respect the user's stated boundaries/reasoning, and surface deeper follow-on patterns.";
      expect(INSIGHTS_DISCOVER_SYSTEM_PROMPT).toContain("user_feedback");
      expect(INSIGHTS_DISCOVER_SYSTEM_PROMPT).toContain(feedbackRule);
      expect(INSIGHTS_DRAFT_SYSTEM_PROMPT).toContain("user_feedback");
      expect(INSIGHTS_DRAFT_SYSTEM_PROMPT).toContain(feedbackRule);
    } finally {
      store.close();
    }
  });

  test("capture and organizeBoard include recorded suggestion feedback reasons in prompts", async () => {
    const store = new MindStore(":memory:");
    try {
      const seed = seedBoard(store);
      store.createSuggestion({
        kind: "experiment",
        title: "Keep weekly reviews lightweight",
        body: "Use a 10-minute review checklist.",
        node_ids: [seed.a.id],
        status: "accepted",
        decision_reason: "Short check-ins work better than long planning sessions",
      });
      const captureCalls: Array<{ system: string; user: string }> = [];
      const captureLlm: LlmClient = {
        async chatJson(system, user) {
          captureCalls.push({ system, user });
          if (captureCalls.length === 1) {
            return JSON.stringify({
              nodes_to_add: [{ temp_id: "t1", title: "Short review", body: "Keep it brief.", themes: ["Habits"] }],
              edges_to_add: [],
              clusters_to_create: [],
              theme_updates: [],
              proposals: [],
            });
          }
          return JSON.stringify({
            summary: "Organized",
            clusters_to_create: [],
            cluster_assignments: [],
            node_themes: [],
            edge_strengths: [],
            node_refinements: [],
            cluster_refinements: [],
            proposals: [],
          });
        },
      };
      const service = CaptureService(store, captureLlm);
      await service.ingestCapture({ text: "Keep reviews short", source: "web" });
      await service.organizeBoard();

      expect(captureCalls).toHaveLength(2);
      expect(captureCalls[0]?.user).toContain("Past suggestion feedback");
      expect(captureCalls[0]?.user).toContain("Short check-ins work better than long planning sessions");
      expect(captureCalls[1]?.user).toContain("Past suggestion feedback");
      expect(captureCalls[1]?.user).toContain("Short check-ins work better than long planning sessions");
    } finally {
      store.close();
    }
  });

  test("suggestions routes enforce password auth with 401 when unauthenticated", async () => {
    const PASSWORD = "correct horse battery staple";
    const h = harness({ authPassword: PASSWORD });
    try {
      seedBoard(h.store);
      const routes: Array<{ method: string; path: string; body?: unknown }> = [
        { method: "GET", path: "/api/suggestions" },
        { method: "POST", path: "/api/suggestions/generate", body: {} },
        {
          method: "POST",
          path: "/api/suggestions/sug_x/respond",
          body: { status: "accepted", decision_reason: "useful" },
        },
        { method: "POST", path: "/api/suggestions/sug_x/promote", body: {} },
        { method: "PATCH", path: "/api/suggestions/sug_x", body: { decision_reason: "updated" } },
        { method: "DELETE", path: "/api/suggestions/sug_x" },
      ];
      for (const route of routes) {
        const response = await request(
          h.app,
          route.method,
          route.path,
          route.body !== undefined ? { body: route.body } : undefined,
        );
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: "Unauthorized" });
      }

      const loginResponse = await request(h.app, "POST", "/api/auth/login", {
        body: { password: PASSWORD },
      });
      expect(loginResponse.status).toBe(200);
      const setCookie = loginResponse.headers.get("set-cookie") ?? "";
      const match = /mind_session=([^;]+)/.exec(setCookie);
      if (!match || !match[1]) throw new Error("Response did not set mind_session");
      const cookie = `mind_session=${match[1]}`;
      const authed = await request(h.app, "GET", "/api/suggestions", { headers: { cookie } });
      expect(authed.status).toBe(200);
      expect(await authed.json()).toEqual([]);
    } finally {
      h.store.close();
    }
  });
});
