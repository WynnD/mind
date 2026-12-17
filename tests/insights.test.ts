import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MindStore } from "../src/db/store";
import type { Edge, GraphState, Insight, MindNode } from "../src/db/types";
import type { LlmClient } from "../src/llm/client";
import { INSIGHTS_DISCOVER_SYSTEM_PROMPT, INSIGHTS_DRAFT_SYSTEM_PROMPT } from "../src/llm/prompts";
import { CaptureService, computePlacement } from "../src/services/capture";
import {
  InsightNotFoundError,
  InsightService,
  InsightValidationError,
  buildStructuralHints,
  type InsightServiceHandle,
  type StructuralHints,
} from "../src/services/insights";
import { createApp, type AppHandler } from "../src/server";

interface LlmCall {
  systemPrompt: string;
  userPrompt: string;
  model?: string;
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
        ...(opts?.model !== undefined ? { model: opts.model } : {}),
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
  insightService?: InsightServiceHandle | null;
  authPassword?: string;
}): { store: MindStore; app: AppHandler } {
  const store = new MindStore(":memory:");
  const llm = options?.llm ?? offlineLlm();
  const captureService = CaptureService(store, llm);
  const insightService =
    options?.insightService === null
      ? undefined
      : options?.insightService ?? InsightService(store, llm);
  const app = createApp({
    store,
    captureService,
    ...(insightService !== undefined ? { insightService } : {}),
    ...(options?.authPassword !== undefined ? { authPassword: options.authPassword } : {}),
  });
  return { store, app };
}

interface SeedBoard {
  a: MindNode;
  b: MindNode;
  c: MindNode;
  d: MindNode;
  e: MindNode;
  f: MindNode;
  career: { id: string; title: string };
  health: { id: string; title: string };
  tools: { id: string; title: string };
  withinCareer: Edge;
  withinHealth: Edge;
  bridge: Edge;
}

function seedClusteredBoard(store: MindStore): SeedBoard {
  const a = store.createNode({
    title: "A",
    body: "body a",
    themes: ["Focus", "Career"],
    x: 0,
    y: 0,
  });
  const b = store.createNode({
    title: "B",
    body: "body b",
    themes: ["Career"],
    x: 320,
    y: 0,
  });
  const c = store.createNode({
    title: "C",
    body: "body c",
    themes: ["Focus", "Sleep"],
    x: 640,
    y: 0,
  });
  const d = store.createNode({
    title: "D",
    body: "body d",
    themes: ["Sleep"],
    x: 960,
    y: 0,
  });
  const e = store.createNode({
    title: "E",
    body: "body e",
    themes: ["Focus", "Craft"],
    x: 1280,
    y: 0,
  });
  const f = store.createNode({
    title: "F",
    body: "body f",
    themes: ["Craft"],
    x: 1600,
    y: 0,
  });
  const career = store.createCluster({ title: "Career", summary: "work", node_ids: [a.id, b.id] });
  const health = store.createCluster({ title: "Health", summary: "body", node_ids: [c.id, d.id] });
  const tools = store.createCluster({ title: "Tools", summary: "build", node_ids: [e.id, f.id] });
  const withinCareer = store.createEdge({
    from_node_id: a.id,
    to_node_id: b.id,
    relation: "supports",
    reason: "career link",
    strength: 2,
  });
  const withinHealth = store.createEdge({
    from_node_id: c.id,
    to_node_id: d.id,
    relation: "supports",
    reason: "health link",
    strength: 1,
  });
  const bridge = store.createEdge({
    from_node_id: a.id,
    to_node_id: c.id,
    relation: "same_pattern",
    reason: "bridge reason",
    strength: 3,
  });
  return { a, b, c, d, e, f, career, health, tools, withinCareer, withinHealth, bridge };
}

describe("InsightService.buildStructuralHints", () => {
  let store: MindStore;

  beforeEach(() => {
    store = new MindStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  test("reports cross-cluster bridges, hub nodes, and shared-theme unlinked cluster pairs", () => {
    const seed = seedClusteredBoard(store);
    const hints = buildStructuralHints(store.getCompactBoardSummary());
    expect(hints.cross_cluster_bridges).toEqual([
      {
        from_node_id: seed.a.id,
        to_node_id: seed.c.id,
        from_cluster: "Career",
        to_cluster: "Health",
        relation: "same_pattern",
        reason: "bridge reason",
        strength: 3,
      },
    ]);
    expect(hints.hub_nodes).toHaveLength(6);
    expect(hints.hub_nodes.slice(0, 2).map((hub) => hub.degree)).toEqual([2, 2]);
    expect(hints.hub_nodes.find((hub) => hub.id === seed.a.id)).toEqual({
      id: seed.a.id,
      title: "A",
      degree: 2,
      cluster_id: seed.career.id,
    });
    expect(hints.unlinked_cluster_pairs).toEqual([
      { cluster_a_title: "Career", cluster_b_title: "Tools", shared_themes: ["Focus"] },
      { cluster_a_title: "Health", cluster_b_title: "Tools", shared_themes: ["Focus"] },
    ]);
  });
});

describe("InsightService", () => {
  let store: MindStore;

  beforeEach(() => {
    store = new MindStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  test("discoverInsights sends board, hints, and existing insights, filters active chains, dedupes all statuses, and snapshots", async () => {
    const seed = seedClusteredBoard(store);
    const existingSaved = store.createInsight({
      title: "Saved",
      narrative: "saved",
      hypothesis: "h",
      node_ids: [seed.b.id, seed.d.id],
    });
    const existingSuggested = store.createInsight({
      title: "Suggested",
      narrative: "suggested",
      hypothesis: "h",
      node_ids: [seed.b.id, seed.c.id],
      status: "suggested",
      origin: "ai",
    });
    const existingDismissed = store.createInsight({
      title: "Dismissed",
      narrative: "dismissed",
      hypothesis: "h",
      node_ids: [seed.a.id, seed.b.id],
      status: "dismissed",
      origin: "ai",
    });

    const response = JSON.stringify({
      summary: "  Found one real bridge  ",
      insights: [
        {
          title: "  Real bridge  ",
          narrative: "  Real narrative  ",
          hypothesis: "  Possibly due to tension  ",
          node_ids: [seed.a.id, seed.c.id],
        },
        {
          title: "Reversed duplicate",
          narrative: "dup",
          hypothesis: "",
          node_ids: [seed.c.id, seed.a.id],
        },
        {
          title: "Saved duplicate",
          narrative: "dup",
          hypothesis: "",
          node_ids: [seed.d.id, seed.b.id],
        },
        {
          title: "Suggested duplicate",
          narrative: "dup",
          hypothesis: "",
          node_ids: [seed.c.id, seed.b.id],
        },
        {
          title: "Dismissed duplicate",
          narrative: "dup",
          hypothesis: "",
          node_ids: [seed.b.id, seed.a.id],
        },
        {
          title: "Invalid single active",
          narrative: "invalid",
          hypothesis: "",
          node_ids: [seed.a.id, "node_missing"],
        },
      ],
    });
    const { llm, calls } = scriptedLlm([response]);
    const service = InsightService(store, llm);
    expect(store.listSnapshots()).toHaveLength(0);

    const result = await service.discoverInsights();
    expect(result.summary).toBe("Found one real bridge");
    expect(result.skipped_duplicates).toBe(4);
    expect(result.created).toHaveLength(1);
    const created = result.created[0]!;
    expect(created.title).toBe("Real bridge");
    expect(created.narrative).toBe("Real narrative");
    expect(created.hypothesis).toBe("Possibly due to tension");
    expect(created.node_ids).toEqual([seed.a.id, seed.c.id]);
    expect(created.status).toBe("suggested");
    expect(created.origin).toBe("ai");
    expect(created.promoted_node_id).toBeNull();
    expect(store.getInsight(created.id)).toEqual(created);
    expect(store.getGraph().insights.map((insight) => insight.id)).toContain(created.id);

    const snapshots = store.listSnapshots();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.actor).toBe("llm_auto_add");
    expect(snapshots[0]?.summary).toBe("Found insights: Found one real bridge");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.systemPrompt).toBe(INSIGHTS_DISCOVER_SYSTEM_PROMPT);
    expect(calls[0]?.tier).toBe("thinking");
    expect(calls[0]?.maxTokens).toBe(65536);
    const prompt = JSON.parse(calls[0]?.userPrompt ?? "{}") as {
      board: { nodes: Array<{ id: string }> };
      existing_insights: Array<{ id: string; status: string; node_ids: string[] }>;
      structural_hints: StructuralHints;
      user_feedback: unknown[];
    };
    expect(prompt.board.nodes.map((node) => node.id).sort()).toEqual(
      [seed.a.id, seed.b.id, seed.c.id, seed.d.id, seed.e.id, seed.f.id].sort(),
    );
    expect(prompt.existing_insights.map((insight) => insight.id)).toEqual(
      expect.arrayContaining([existingSaved.id, existingSuggested.id, existingDismissed.id]),
    );
    expect(prompt.existing_insights.map((insight) => insight.status).sort()).toEqual([
      "dismissed",
      "saved",
      "suggested",
    ]);
    expect(prompt.structural_hints.cross_cluster_bridges).toHaveLength(1);
    expect(prompt.structural_hints.cross_cluster_bridges[0]?.from_node_id).toBe(seed.a.id);
    expect(prompt.structural_hints.cross_cluster_bridges[0]?.to_node_id).toBe(seed.c.id);
    expect(prompt.structural_hints.hub_nodes.find((hub) => hub.id === seed.a.id)?.degree).toBe(2);
    expect(prompt.structural_hints.unlinked_cluster_pairs.map((pair) => pair.cluster_a_title)).toEqual([
      "Career",
      "Health",
    ]);
    expect(prompt.user_feedback).toEqual([]);
  });

  test("discoverInsights drops invalid candidates and writes no snapshot when nothing new survives", async () => {
    const seed = seedClusteredBoard(store);
    store.createInsight({
      title: "Existing",
      narrative: "existing",
      node_ids: [seed.a.id, seed.c.id],
    });
    const response = JSON.stringify({
      summary: "Only duplicates",
      insights: [
        {
          title: "Reverse dup",
          narrative: "dup",
          hypothesis: "",
          node_ids: [seed.c.id, seed.a.id],
        },
        {
          title: "Invalid",
          narrative: "bad",
          hypothesis: "",
          node_ids: [seed.b.id, "node_missing"],
        },
      ],
    });
    const { llm } = scriptedLlm([response]);
    const service = InsightService(store, llm);
    const result = await service.discoverInsights();
    expect(result.summary).toBe("Only duplicates");
    expect(result.created).toEqual([]);
    expect(result.skipped_duplicates).toBe(1);
    expect(store.listSnapshots()).toEqual([]);
  });

  test("discoverInsights rejects boards with fewer than two active nodes and wraps invalid LLM output", async () => {
    store.createNode({ title: "Only", body: "one", x: 0, y: 0 });
    const { llm, calls } = scriptedLlm(["{not json"]);
    const service = InsightService(store, llm);

    const boardError = await failureOf(service.discoverInsights());
    expect(boardError).toBeInstanceOf(InsightValidationError);
    expect(boardError.message).toBe("Add at least two cards before finding insights");
    expect(calls).toHaveLength(0);

    store.createNode({ title: "Second", body: "two", x: 100, y: 0 });
    const parseError = await failureOf(service.discoverInsights());
    expect(parseError.message).toContain("Insights discovery response was invalid");
    expect(parseError).not.toBeInstanceOf(InsightValidationError);
  });

  test("draftInsight sends selected nodes in user order with connecting edges and clusters, forces exact node_ids, and does not mutate DB", async () => {
    const seed = seedClusteredBoard(store);
    const draftResponse = JSON.stringify({
      title: "  Drafted bridge  ",
      narrative: "  Drafted narrative across cards.  ",
      hypothesis: "  Could this be tension?  ",
      node_ids: ["node_hallucinated", seed.c.id],
    });
    const { llm, calls } = scriptedLlm([draftResponse]);
    const service = InsightService(store, llm);
    const before = store.getExportJson();
    const beforeSnapshots = store.listSnapshots();

    const draft = await service.draftInsight([seed.c.id, seed.a.id, seed.b.id, seed.c.id, "node_missing"]);
    expect(draft.title).toBe("Drafted bridge");
    expect(draft.narrative).toBe("Drafted narrative across cards.");
    expect(draft.hypothesis).toBe("Could this be tension?");
    expect(draft.node_ids).toEqual([seed.c.id, seed.a.id, seed.b.id]);

    const after = store.getExportJson();
    expect(after.nodes).toEqual(before.nodes);
    expect(after.edges).toEqual(before.edges);
    expect(after.insights).toEqual(before.insights);
    expect(after.clusters).toEqual(before.clusters);
    expect(store.listSnapshots()).toEqual(beforeSnapshots);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.systemPrompt).toBe(INSIGHTS_DRAFT_SYSTEM_PROMPT);
    expect(calls[0]?.tier).toBe("thinking");
    expect(calls[0]?.maxTokens).toBe(65536);
    const prompt = JSON.parse(calls[0]?.userPrompt ?? "{}") as {
      selected_nodes: Array<{ id: string }>;
      connecting_edges: Array<{ id: string }>;
      cluster_context: Array<{ id: string; title: string }>;
      user_feedback: unknown[];
    };
    expect(prompt.selected_nodes.map((node) => node.id)).toEqual([seed.c.id, seed.a.id, seed.b.id]);
    expect(prompt.connecting_edges.map((edge) => edge.id).sort()).toEqual(
      [seed.withinCareer.id, seed.bridge.id].sort(),
    );
    expect(prompt.cluster_context.map((cluster) => cluster.title).sort()).toEqual(["Career", "Health"]);
    expect(prompt.user_feedback).toEqual([]);
  });

  test("draftInsight rejects fewer than two active selected nodes and wraps invalid LLM output", async () => {
    const seed = seedClusteredBoard(store);
    const { llm, calls } = scriptedLlm(["{not json"]);
    const service = InsightService(store, llm);

    const selectionError = await failureOf(service.draftInsight([seed.a.id, seed.a.id, "node_missing"]));
    expect(selectionError).toBeInstanceOf(InsightValidationError);
    expect(selectionError.message).toBe("Select at least two cards to draft an insight");
    expect(calls).toHaveLength(0);

    const parseError = await failureOf(service.draftInsight([seed.a.id, seed.b.id]));
    expect(parseError.message).toContain("Insights draft response was invalid");
    expect(parseError).not.toBeInstanceOf(InsightValidationError);
  });

  test("promoteHypothesis creates a bridging idea near the chain, saves suggested insights, snapshots, and is idempotent", () => {
    const seed = seedClusteredBoard(store);
    const archived = store.createNode({
      title: "Archived",
      body: "old",
      themes: ["IgnoredTheme"],
      x: 0,
      y: 0,
    });
    store.archiveNode(archived.id);
    const insight = store.createInsight({
      title: "Insight to promote",
      narrative: "narrative",
      hypothesis: "Possibly because capture lacks a weekly review trigger",
      node_ids: [seed.a.id, archived.id, seed.b.id, seed.c.id],
      status: "suggested",
      origin: "ai",
    });

    const expectedPlacement = computePlacement(
      { near_node_id: seed.a.id },
      store.getGraph().nodes,
    );
    const service = InsightService(store, scriptedLlm([]).llm);
    const nodeCountBefore = store.getGraph().nodes.length;

    const result = service.promoteHypothesis(insight.id);
    expect(result.reused).toBe(false);
    expect(result.node.title).toBe("Insight to promote");
    expect(result.node.body).toBe("Possibly because capture lacks a weekly review trigger");
    expect(result.node.themes).toEqual(["Focus", "Career", "Sleep"]);
    expect(result.node.meta).toEqual({ from_insight_id: insight.id, kind: "insight_hypothesis" });
    expect(result.node.x).toBe(expectedPlacement.x);
    expect(result.node.y).toBe(expectedPlacement.y);
    expect(result.node.cluster_id).toBeNull();
    expect(result.edges).toHaveLength(3);
    expect(result.edges.map((edge) => edge.to_node_id)).toEqual([seed.a.id, seed.b.id, seed.c.id]);
    for (const edge of result.edges) {
      expect(edge.from_node_id).toBe(result.node.id);
      expect(edge.relation).toBe("same_pattern");
      expect(edge.strength).toBe(2);
      expect(edge.reason).toBe("Hypothesis bridging insight: Insight to promote");
    }
    expect(result.insight.promoted_node_id).toBe(result.node.id);
    expect(result.insight.status).toBe("saved");
    expect(store.getInsight(insight.id)?.promoted_node_id).toBe(result.node.id);
    expect(store.getGraph().nodes).toHaveLength(nodeCountBefore + 1);

    const snapshots = store.listSnapshots();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.actor).toBe("user");
    expect(snapshots[0]?.summary).toBe("Promoted insight hypothesis: Insight to promote");

    const second = service.promoteHypothesis(insight.id);
    expect(second.reused).toBe(true);
    expect(second.node.id).toBe(result.node.id);
    expect(second.edges).toEqual([]);
    expect(second.insight.promoted_node_id).toBe(result.node.id);
    expect(second.insight.status).toBe("saved");
    expect(store.getGraph().nodes).toHaveLength(nodeCountBefore + 1);
    expect(store.listSnapshots()).toHaveLength(1);
  });

  test("promoteHypothesis honors opts overrides, falls back to body slice for title, and rejects missing or empty hypotheses", () => {
    const seed = seedClusteredBoard(store);
    const service = InsightService(store, scriptedLlm([]).llm);

    const overridden = store.createInsight({
      title: "Original",
      narrative: "n",
      hypothesis: "Original hypothesis",
      node_ids: [seed.a.id, seed.b.id],
    });
    const overrideResult = service.promoteHypothesis(overridden.id, {
      title: "  Custom title  ",
      body: "  Custom body  ",
    });
    expect(overrideResult.reused).toBe(false);
    expect(overrideResult.node.title).toBe("Custom title");
    expect(overrideResult.node.body).toBe("Custom body");
    expect(overrideResult.edges[0]?.reason).toBe("Hypothesis bridging insight: Custom title");
    expect(overrideResult.insight.status).toBe("saved");
    const snapshotsAfterOverride = store.listSnapshots().length;

    const longHypothesis =
      "This hypothesis is deliberately longer than fifty-six characters to check fallback title.";
    expect(longHypothesis.length).toBeGreaterThan(56);
    const fallback = store.createInsight({
      title: "   ",
      narrative: "n",
      hypothesis: longHypothesis,
      node_ids: [seed.a.id, seed.b.id],
    });
    const fallbackResult = service.promoteHypothesis(fallback.id);
    expect(fallbackResult.node.title).toBe(longHypothesis.slice(0, 56));
    expect(fallbackResult.node.body).toBe(longHypothesis);
    expect(store.listSnapshots().length).toBe(snapshotsAfterOverride + 1);

    const emptyHypothesis = store.createInsight({
      title: "Empty hypothesis",
      narrative: "n",
      hypothesis: "   ",
      node_ids: [seed.a.id, seed.b.id],
      status: "suggested",
      origin: "ai",
    });
    const nodeCount = store.getGraph().nodes.length;
    const snapshotCount = store.listSnapshots().length;
    expect(() => service.promoteHypothesis(emptyHypothesis.id)).toThrow(
      "Insight has no hypothesis to turn into a card",
    );
    expect(() => service.promoteHypothesis(emptyHypothesis.id)).toThrow(InsightValidationError);
    expect(store.getInsight(emptyHypothesis.id)?.status).toBe("suggested");
    expect(store.getInsight(emptyHypothesis.id)?.promoted_node_id).toBeNull();
    expect(store.getGraph().nodes).toHaveLength(nodeCount);
    expect(store.listSnapshots()).toHaveLength(snapshotCount);

    expect(() => service.promoteHypothesis("ins_missing")).toThrow(InsightNotFoundError);
    expect(() => service.promoteHypothesis("ins_missing")).toThrow(/Insight not found: ins_missing/);
  });
});

describe("HTTP API insights routes", () => {
  test("GET/POST/PATCH/DELETE /api/insights validate payloads, filter, snapshot, and hide dismissed from default graph", async () => {
    const h = harness({ insightService: null });
    try {
      const a = h.store.createNode({ title: "A", body: "a", x: 0, y: 0 });
      const b = h.store.createNode({ title: "B", body: "b", x: 10, y: 0 });
      const c = h.store.createNode({ title: "C", body: "c", x: 20, y: 0 });

      const create1 = await request(h.app, "POST", "/api/insights", {
        body: {
          title: "  Route insight  ",
          narrative: "  Route narrative  ",
          hypothesis: "  Maybe safety  ",
          node_ids: [a.id, b.id],
          status: "suggested",
        },
      });
      expect(create1.status).toBe(201);
      const body1 = (await create1.json()) as { insight: Insight; graph: GraphState };
      expect(body1.insight.title).toBe("Route insight");
      expect(body1.insight.narrative).toBe("Route narrative");
      expect(body1.insight.hypothesis).toBe("Maybe safety");
      expect(body1.insight.node_ids).toEqual([a.id, b.id]);
      expect(body1.insight.status).toBe("suggested");
      expect(body1.insight.origin).toBe("user");
      expect(body1.graph.insights.map((insight) => insight.id)).toEqual([body1.insight.id]);
      expect(h.store.listSnapshots()[0]?.actor).toBe("user");
      expect(h.store.listSnapshots()[0]?.summary).toBe("Created insight: Route insight");

      const invalidPayloads: unknown[] = [
        { narrative: "", node_ids: [a.id, b.id] },
        { narrative: "ok", node_ids: [a.id] },
        { narrative: "ok", node_ids: [a.id, a.id] },
        { narrative: "ok", node_ids: [a.id, "node_missing"] },
        { narrative: "ok", node_ids: [a.id, b.id], status: "dismissed" },
        { narrative: "ok", node_ids: [a.id, b.id], title: 123 },
        { narrative: "ok", node_ids: [a.id, b.id], hypothesis: 123 },
      ];
      for (const payload of invalidPayloads) {
        const response = await request(h.app, "POST", "/api/insights", { body: payload });
        expect(response.status).toBe(400);
      }
      expect(h.store.getExportJson().insights).toHaveLength(1);
      expect(h.store.listSnapshots()).toHaveLength(1);

      const create2 = await request(h.app, "POST", "/api/insights", {
        body: {
          title: "Saved insight",
          narrative: "Saved narrative",
          node_ids: [b.id, c.id],
        },
      });
      expect(create2.status).toBe(201);
      const body2 = (await create2.json()) as { insight: Insight; graph: GraphState };
      expect(body2.insight.status).toBe("saved");
      expect(body2.insight.hypothesis).toBe("");
      expect(body2.graph.insights.map((insight) => insight.id)).toEqual([body2.insight.id, body1.insight.id]);

      const create3 = await request(h.app, "POST", "/api/insights", {
        body: {
          title: "To dismiss",
          narrative: "Dismiss narrative",
          node_ids: [a.id, c.id],
        },
      });
      expect(create3.status).toBe(201);
      const body3 = (await create3.json()) as { insight: Insight; graph: GraphState };

      const delete3 = await request(h.app, "DELETE", `/api/insights/${body3.insight.id}`);
      expect(delete3.status).toBe(200);
      const deleted3 = (await delete3.json()) as { insight: Insight; graph: GraphState };
      expect(deleted3.insight.status).toBe("dismissed");
      expect(deleted3.graph.insights.map((insight) => insight.id)).toEqual([
        body2.insight.id,
        body1.insight.id,
      ]);
      expect(h.store.listSnapshots()[0]?.actor).toBe("user");
      expect(h.store.listSnapshots()[0]?.summary).toBe("Dismissed insight: To dismiss");

      const graphDefault = (await (
        await request(h.app, "GET", "/api/graph")
      ).json()) as GraphState;
      expect(graphDefault.insights.map((insight) => insight.id)).toEqual([
        body2.insight.id,
        body1.insight.id,
      ]);
      const graphArchived = (await (
        await request(h.app, "GET", "/api/graph?includeArchived=1")
      ).json()) as GraphState;
      expect(graphArchived.insights.map((insight) => insight.id)).toEqual([
        body2.insight.id,
        body1.insight.id,
        body3.insight.id,
      ]);

      const listInsights = async (path: string): Promise<Insight[]> => {
        const response = await request(h.app, "GET", path);
        expect(response.status).toBe(200);
        return (await response.json()) as Insight[];
      };
      expect((await listInsights("/api/insights")).map((insight) => insight.id)).toEqual([
        body2.insight.id,
        body1.insight.id,
      ]);
      expect((await listInsights("/api/insights?includeDismissed=1")).map((insight) => insight.id)).toEqual([
        body2.insight.id,
        body1.insight.id,
        body3.insight.id,
      ]);
      expect((await listInsights("/api/insights?status=suggested")).map((insight) => insight.id)).toEqual([
        body1.insight.id,
      ]);
      expect((await listInsights("/api/insights?status=saved")).map((insight) => insight.id)).toEqual([
        body2.insight.id,
      ]);
      expect((await listInsights("/api/insights?status=dismissed")).map((insight) => insight.id)).toEqual([
        body3.insight.id,
      ]);
      expect((await listInsights(`/api/insights?node_id=${encodeURIComponent(a.id)}`)).map((insight) => insight.id)).toEqual([
        body1.insight.id,
      ]);
      expect((await listInsights(`/api/insights?node_id=${encodeURIComponent(b.id)}`)).map((insight) => insight.id)).toEqual([
        body2.insight.id,
        body1.insight.id,
      ]);
      expect(
        (
          await listInsights(
            `/api/insights?node_id=${encodeURIComponent(a.id)}&includeDismissed=1`,
          )
        ).map((insight) => insight.id),
      ).toEqual([body1.insight.id, body3.insight.id]);
      const badStatus = await request(h.app, "GET", "/api/insights?status=bogus");
      expect(badStatus.status).toBe(400);
      expect(await badStatus.json()).toEqual({ error: "status must be suggested, saved, or dismissed" });

      const patchResponse = await request(h.app, "PATCH", `/api/insights/${body1.insight.id}`, {
        body: {
          title: "  Saved route insight  ",
          narrative: "  Edited narrative  ",
          hypothesis: "Could be tension?",
          status: "saved",
        },
      });
      expect(patchResponse.status).toBe(200);
      const patched = (await patchResponse.json()) as { insight: Insight; graph: GraphState };
      expect(patched.insight.title).toBe("Saved route insight");
      expect(patched.insight.narrative).toBe("Edited narrative");
      expect(patched.insight.hypothesis).toBe("Could be tension?");
      expect(patched.insight.status).toBe("saved");
      expect(patched.insight.updated_at >= body1.insight.updated_at).toBe(true);
      expect(patched.graph.insights.some((insight) => insight.id === body1.insight.id && insight.status === "saved")).toBe(
        true,
      );
      expect(h.store.listSnapshots()[0]?.actor).toBe("user");
      expect(h.store.listSnapshots()[0]?.summary).toBe("Updated insight: Saved route insight");

      const emptyPatch = await request(h.app, "PATCH", `/api/insights/${body1.insight.id}`, { body: {} });
      expect(emptyPatch.status).toBe(400);
      expect(await emptyPatch.json()).toEqual({ error: "No updatable fields provided" });
      const badNarrativePatch = await request(h.app, "PATCH", `/api/insights/${body1.insight.id}`, {
        body: { narrative: "   " },
      });
      expect(badNarrativePatch.status).toBe(400);
      const oneNodePatch = await request(h.app, "PATCH", `/api/insights/${body1.insight.id}`, {
        body: { node_ids: [a.id] },
      });
      expect(oneNodePatch.status).toBe(400);
      const badStatusPatch = await request(h.app, "PATCH", `/api/insights/${body1.insight.id}`, {
        body: { status: "bogus" },
      });
      expect(badStatusPatch.status).toBe(400);
      const missingPatch = await request(h.app, "PATCH", "/api/insights/ins_missing", {
        body: { title: "x" },
      });
      expect(missingPatch.status).toBe(404);
      expect(await missingPatch.json()).toEqual({ error: "Insight not found" });

      const delete2 = await request(h.app, "DELETE", `/api/insights/${body2.insight.id}`);
      expect(delete2.status).toBe(200);
      const deleted2 = (await delete2.json()) as { insight: Insight; graph: GraphState };
      expect(deleted2.insight.status).toBe("dismissed");
      expect(deleted2.graph.insights.map((insight) => insight.id)).toEqual([body1.insight.id]);
      expect(h.store.listSnapshots()[0]?.summary).toBe("Dismissed insight: Saved insight");
      const missingDelete = await request(h.app, "DELETE", "/api/insights/ins_missing");
      expect(missingDelete.status).toBe(404);
      expect(await missingDelete.json()).toEqual({ error: "Insight not found" });
    } finally {
      h.store.close();
    }
  });

  test("discover, draft, and promote endpoints are wired with mocked LLM and graph responses", async () => {
    const store = new MindStore(":memory:");
    const seed = seedClusteredBoard(store);
    const discoverResponse = JSON.stringify({
      summary: "Discovered bridge",
      insights: [
        {
          title: "Bridge insight",
          narrative: "Narrative connecting cards.",
          hypothesis: "Possibly due to shared tension.",
          node_ids: [seed.a.id, seed.c.id],
        },
      ],
    });
    const draftResponse = JSON.stringify({
      title: "Draft title",
      narrative: "Draft narrative.",
      hypothesis: "Could be tension?",
      node_ids: ["node_hallucinated", seed.a.id],
    });
    const scripted = scriptedLlm([discoverResponse, draftResponse]);
    const app = createApp({
      store,
      captureService: CaptureService(store, scripted.llm),
      insightService: InsightService(store, scripted.llm),
    });
    try {
      const discoverRes = await request(app, "POST", "/api/insights/discover");
      expect(discoverRes.status).toBe(200);
      const discoverBody = (await discoverRes.json()) as {
        summary: string;
        created: Insight[];
        skipped_duplicates: number;
        graph: GraphState;
      };
      expect(discoverBody.summary).toBe("Discovered bridge");
      expect(discoverBody.skipped_duplicates).toBe(0);
      expect(discoverBody.created).toHaveLength(1);
      const createdInsight = discoverBody.created[0]!;
      expect(createdInsight.status).toBe("suggested");
      expect(createdInsight.origin).toBe("ai");
      expect(discoverBody.graph.insights.map((insight) => insight.id)).toEqual([createdInsight.id]);
      expect(store.listSnapshots()[0]?.actor).toBe("llm_auto_add");
      expect(scripted.calls[0]?.tier).toBe("thinking");
      expect(scripted.calls[0]?.systemPrompt).toBe(INSIGHTS_DISCOVER_SYSTEM_PROMPT);

      const beforeDraft = store.getExportJson();
      const draftRes = await request(app, "POST", "/api/insights/draft", {
        body: { node_ids: [seed.c.id, seed.a.id, seed.b.id, seed.c.id, "node_missing"] },
      });
      expect(draftRes.status).toBe(200);
      const draftBody = (await draftRes.json()) as {
        draft: { title: string; narrative: string; hypothesis: string; node_ids: string[] };
      };
      expect(draftBody.draft.title).toBe("Draft title");
      expect(draftBody.draft.narrative).toBe("Draft narrative.");
      expect(draftBody.draft.hypothesis).toBe("Could be tension?");
      expect(draftBody.draft.node_ids).toEqual([seed.c.id, seed.a.id, seed.b.id]);
      expect(store.getExportJson().insights).toEqual(beforeDraft.insights);
      expect(store.getExportJson().nodes).toEqual(beforeDraft.nodes);
      expect(store.getExportJson().edges).toEqual(beforeDraft.edges);
      expect(store.listSnapshots()).toHaveLength(1);
      expect(scripted.calls[1]?.tier).toBe("thinking");
      expect(scripted.calls[1]?.systemPrompt).toBe(INSIGHTS_DRAFT_SYSTEM_PROMPT);

      const badDraft = await request(app, "POST", "/api/insights/draft", {
        body: { node_ids: [seed.a.id, seed.a.id] },
      });
      expect(badDraft.status).toBe(400);
      const badDraftBody = (await badDraft.json()) as { error: string };
      expect(badDraftBody.error).toBe(
        "Select at least two cards to draft an insight",
      );
      const badArray = await request(app, "POST", "/api/insights/draft", {
        body: { node_ids: "nope" },
      });
      expect(badArray.status).toBe(400);

      const promoteRes = await request(app, "POST", `/api/insights/${createdInsight.id}/promote`, {
        body: { title: "  Promoted Bridge Card  " },
      });
      expect(promoteRes.status).toBe(201);
      const promoted = (await promoteRes.json()) as {
        insight: Insight;
        node: MindNode;
        edges: Edge[];
        reused: boolean;
        graph: GraphState;
      };
      expect(promoted.reused).toBe(false);
      expect(promoted.node.title).toBe("Promoted Bridge Card");
      expect(promoted.node.body).toBe("Possibly due to shared tension.");
      expect(promoted.node.meta).toEqual({ from_insight_id: createdInsight.id, kind: "insight_hypothesis" });
      expect(promoted.edges.map((edge) => edge.to_node_id)).toEqual([seed.a.id, seed.c.id]);
      for (const edge of promoted.edges) {
        expect(edge.from_node_id).toBe(promoted.node.id);
        expect(edge.relation).toBe("same_pattern");
        expect(edge.strength).toBe(2);
        expect(edge.reason).toBe("Hypothesis bridging insight: Promoted Bridge Card");
      }
      expect(promoted.insight.promoted_node_id).toBe(promoted.node.id);
      expect(promoted.insight.status).toBe("saved");
      expect(promoted.graph.insights.find((insight) => insight.id === createdInsight.id)?.promoted_node_id).toBe(
        promoted.node.id,
      );
      expect(promoted.graph.nodes.some((node) => node.id === promoted.node.id)).toBe(true);
      expect(store.listSnapshots()[0]?.actor).toBe("user");
      expect(store.listSnapshots()[0]?.summary).toBe(
        "Promoted insight hypothesis: Promoted Bridge Card",
      );

      const repeatRes = await request(app, "POST", `/api/insights/${createdInsight.id}/promote`);
      expect(repeatRes.status).toBe(200);
      const repeated = (await repeatRes.json()) as {
        insight: Insight;
        node: MindNode;
        edges: Edge[];
        reused: boolean;
        graph: GraphState;
      };
      expect(repeated.reused).toBe(true);
      expect(repeated.node.id).toBe(promoted.node.id);
      expect(repeated.edges).toEqual([]);
      expect(store.listSnapshots()).toHaveLength(2);

      const missingPromote = await request(app, "POST", "/api/insights/ins_missing/promote");
      expect(missingPromote.status).toBe(404);
      expect(await missingPromote.json()).toEqual({ error: "Insight not found: ins_missing" });

      const emptyInsight = store.createInsight({
        title: "No hypothesis",
        narrative: "n",
        hypothesis: "   ",
        node_ids: [seed.a.id, seed.b.id],
      });
      const emptyPromote = await request(app, "POST", `/api/insights/${emptyInsight.id}/promote`);
      expect(emptyPromote.status).toBe(400);
      expect(await emptyPromote.json()).toEqual({
        error: "Insight has no hypothesis to turn into a card",
      });
    } finally {
      store.close();
    }
  });

  test("AI routes return 400 when unconfigured, discover rejects tiny boards, and LLM failures map to 502", async () => {
    const unconfigured = harness({ insightService: null });
    try {
      const routes: Array<{ method: string; path: string; body?: unknown }> = [
        { method: "POST", path: "/api/insights/discover" },
        { method: "POST", path: "/api/insights/draft", body: { node_ids: ["node_a", "node_b"] } },
        { method: "POST", path: "/api/insights/ins_x/promote", body: {} },
      ];
      for (const route of routes) {
        const response = await request(
          unconfigured.app,
          route.method,
          route.path,
          route.body !== undefined ? { body: route.body } : undefined,
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "Insights service is not configured" });
      }
    } finally {
      unconfigured.store.close();
    }

    const tiny = harness({ llm: scriptedLlm([JSON.stringify({ summary: "x", insights: [] })]).llm });
    try {
      tiny.store.createNode({ title: "Only one", body: "one", x: 0, y: 0 });
      const tinyResponse = await request(tiny.app, "POST", "/api/insights/discover");
      expect(tinyResponse.status).toBe(400);
      expect(await tinyResponse.json()).toEqual({ error: "Add at least two cards before finding insights" });
    } finally {
      tiny.store.close();
    }

    const failing = harness({
      llm: {
        async chatJson() {
          throw new Error("upstream down");
        },
      },
    });
    try {
      const seed = seedClusteredBoard(failing.store);
      const discoverFail = await request(failing.app, "POST", "/api/insights/discover");
      expect(discoverFail.status).toBe(502);
      expect(await discoverFail.json()).toEqual({ error: "Discover insights failed: upstream down" });
      const draftFail = await request(failing.app, "POST", "/api/insights/draft", {
        body: { node_ids: [seed.a.id, seed.b.id] },
      });
      expect(draftFail.status).toBe(502);
      expect(await draftFail.json()).toEqual({ error: "Draft insight failed: upstream down" });
    } finally {
      failing.store.close();
    }
  });

  test("insights routes enforce password auth with 401 when unauthenticated", async () => {
    const PASSWORD = "correct horse battery staple";
    const h = harness({ authPassword: PASSWORD });
    try {
      seedClusteredBoard(h.store);
      const routes: Array<{ method: string; path: string; body?: unknown }> = [
        { method: "GET", path: "/api/insights" },
        { method: "POST", path: "/api/insights", body: { narrative: "n", node_ids: ["node_a", "node_b"] } },
        { method: "POST", path: "/api/insights/discover" },
        { method: "POST", path: "/api/insights/draft", body: { node_ids: ["node_a", "node_b"] } },
        { method: "POST", path: "/api/insights/ins_x/promote", body: {} },
        { method: "PATCH", path: "/api/insights/ins_x", body: { title: "x" } },
        { method: "DELETE", path: "/api/insights/ins_x" },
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
      const authed = await request(h.app, "GET", "/api/insights", { headers: { cookie } });
      expect(authed.status).toBe(200);
      const authedInsights = (await authed.json()) as Insight[];
      expect(authedInsights).toEqual([]);
    } finally {
      h.store.close();
    }
  });
});
