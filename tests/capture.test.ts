import { beforeEach, afterEach, describe, expect, test } from "bun:test";
import { MindStore } from "../src/db/store";
import { OpenAiLlmClient, type LlmClient } from "../src/llm/client";
import { CAPTURE_SYSTEM_PROMPT, ORGANIZE_SYSTEM_PROMPT, TWEAK_SYSTEM_PROMPT } from "../src/llm/prompts";
import { CaptureService } from "../src/services/capture";

interface LlmCall {
  systemPrompt: string;
  userPrompt: string;
  model?: string;
  tier?: "fast" | "thinking";
  maxTokens?: number;
}

interface ScriptedLlm {
  llm: LlmClient;
  calls: LlmCall[];
}

function scriptedLlm(responses: string[]): ScriptedLlm {
  const calls: LlmCall[] = [];
  // Deterministic offline stand-in: tests never touch a local LLM endpoint.
  return {
    calls,
    llm: {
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
    },
  };
}

async function withMockFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response>,
  fn: () => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as unknown as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}

const SOURCE_HTML = `<!doctype html>
  <html>
    <head>
      <title>Fallback page title</title>
      <meta property="og:title" content="Source Title">
      <meta property="og:description" content="Source description">
      <meta property="og:image" content="/cover.png">
      <meta property="og:site_name" content="Example Site">
      <link rel="icon" href="/favicon.png">
    </head>
    <body>
      <article>
        <h1>Source Title</h1>
        <p>${"Focused work builds durable understanding through deliberate practice. ".repeat(15)}</p>
        <p>Second paragraph about capture and organization.</p>
      </article>
    </body>
  </html>`;

function throwingLlm(message: string): { llm: LlmClient; calls: LlmCall[] } {
  const calls: LlmCall[] = [];
  return {
    calls,
    llm: {
      async chatJson(systemPrompt, userPrompt) {
        calls.push({ systemPrompt, userPrompt });
        throw new Error(message);
      },
    },
  };
}

const distance = (x1: number, y1: number, x2: number, y2: number): number => Math.hypot(x2 - x1, y2 - y1);

async function failureOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof Error) return err;
    throw new Error(`Non-Error rejection: ${String(err)}`);
  }
  throw new Error("Expected the promise to reject, but it resolved");
}

describe("OpenAiLlmClient guardrails", () => {
  test("validates allowedModels in the constructor", () => {
    expect(() => new OpenAiLlmClient({ model: "glm-5.3-flash", allowedModels: ["gpt-4o-mini"] })).toThrow(
      /Model not in LLM_ALLOWED_MODELS/,
    );
    expect(() => new OpenAiLlmClient({ model: "qwen3", allowedModels: ["gpt-4o-mini"] })).toThrow(
      /Model not in LLM_ALLOWED_MODELS/,
    );
    expect(
      () =>
        new OpenAiLlmClient({
          model: "gpt-4o-mini",
          thinkingModel: "gpt-4o",
          allowedModels: ["gpt-4o-mini"],
        }),
    ).toThrow(/Model not in LLM_ALLOWED_MODELS: gpt-4o/);
    const client = new OpenAiLlmClient({
      model: "gpt-4o-mini",
      thinkingModel: "gpt-4o",
      allowedModels: ["gpt-4o-mini", "gpt-4o"],
    });
    expect(client.model).toBe("gpt-4o-mini");
    expect(client.thinkingModel).toBe("gpt-4o");
    expect(new OpenAiLlmClient({ model: "anything-goes" }).allowedModels).toBeNull();
  });

  test("reads LLM_ALLOWED_MODELS from the environment and rejects unlisted models", () => {
    const original = process.env.LLM_ALLOWED_MODELS;
    process.env.LLM_ALLOWED_MODELS = " gpt-4o-mini , gpt-4o, ";
    try {
      const client = new OpenAiLlmClient();
      expect(client.allowedModels).toEqual(["gpt-4o-mini", "gpt-4o"]);
      expect(() => new OpenAiLlmClient({ model: "qwen3" })).toThrow(/Model not in LLM_ALLOWED_MODELS/);
    } finally {
      if (original === undefined) delete process.env.LLM_ALLOWED_MODELS;
      else process.env.LLM_ALLOWED_MODELS = original;
    }
  });

  test("rejects a disallowed per-call model override before any network call", async () => {
    const client = new OpenAiLlmClient({
      model: "gpt-4o-mini",
      thinkingModel: "gpt-4o",
      allowedModels: ["gpt-4o-mini", "gpt-4o"],
    });
    const err = await failureOf(client.chatJson("system", "user", { model: "qwen3" }));
    expect(err.message).toContain("Model not in LLM_ALLOWED_MODELS");
  });

  test("sends OpenAI-compatible payload, routes tiers, and strips think blocks plus code fences", async () => {
    interface ChatRequest {
      model: string;
      messages: Array<{ role: string; content: string }>;
      temperature: number;
      max_tokens: number;
      response_format: { type: string };
    }
    const requests: ChatRequest[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        requests.push((await req.json()) as ChatRequest);
        return Response.json({
          choices: [{ message: { content: "<think>reasoning</think>\n```json\n{\"ok\":true}\n```" } }],
        });
      },
    });
    try {
      const client = new OpenAiLlmClient({
        baseUrl: `http://127.0.0.1:${server.port}`,
        model: "fast-model",
        thinkingModel: "thinking-model",
      });
      const fastText = await client.chatJson("sys", "usr", { tier: "fast", maxTokens: 512 });
      expect(fastText).toBe('{"ok":true}');
      const thinkingText = await client.chatJson("sys", "usr", { tier: "thinking" });
      expect(thinkingText).toBe('{"ok":true}');
      expect(requests).toHaveLength(2);
      const fastRequest = requests[0];
      expect(fastRequest?.model).toBe("fast-model");
      expect(fastRequest?.temperature).toBe(0.01);
      expect(fastRequest?.max_tokens).toBe(512);
      expect(fastRequest?.response_format).toEqual({ type: "json_object" });
      expect(fastRequest?.messages).toEqual([
        { role: "system", content: "sys" },
        { role: "user", content: "usr" },
      ]);
      expect(requests[1]?.model).toBe("thinking-model");
      expect(requests[1]?.max_tokens).toBe(65536);
    } finally {
      server.stop(true);
    }
  });

  test("sends Authorization when apiKey is set and omits it when unset", async () => {
    const authorizationHeaders: Array<string | null> = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        authorizationHeaders.push(req.headers.get("authorization"));
        return Response.json({ choices: [{ message: { content: "{}" } }] });
      },
    });
    try {
      const withKey = new OpenAiLlmClient({
        baseUrl: `http://127.0.0.1:${server.port}`,
        model: "gpt-4o-mini",
        apiKey: "secret-key",
      });
      await withKey.chatJson("sys", "usr");
      const withoutKey = new OpenAiLlmClient({
        baseUrl: `http://127.0.0.1:${server.port}`,
        model: "gpt-4o-mini",
      });
      await withoutKey.chatJson("sys", "usr");
      expect(authorizationHeaders).toEqual(["Bearer secret-key", null]);
    } finally {
      server.stop(true);
    }
  });

  test("accepts baseUrl with trailing /v1 and honors LLM_TIMEOUT_MS", async () => {
    const seenPaths: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        seenPaths.push(new URL(req.url).pathname);
        return Response.json({ choices: [{ message: { content: "{}" } }] });
      },
    });
    const prevTimeout = process.env.LLM_TIMEOUT_MS;
    process.env.LLM_TIMEOUT_MS = "45000";
    try {
      const withV1 = new OpenAiLlmClient({
        baseUrl: `http://127.0.0.1:${server.port}/v1/`,
        model: "gpt-4o-mini",
      });
      expect(withV1.timeoutMs).toBe(45000);
      await withV1.chatJson("sys", "usr");
      expect(seenPaths).toEqual(["/v1/chat/completions"]);
    } finally {
      if (prevTimeout === undefined) delete process.env.LLM_TIMEOUT_MS;
      else process.env.LLM_TIMEOUT_MS = prevTimeout;
      server.stop(true);
    }
  });

  test("surfaces non-OK responses", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: async () => new Response("upstream down", { status: 503 }),
    });
    try {
      const client = new OpenAiLlmClient({
        baseUrl: `http://127.0.0.1:${server.port}`,
        model: "gpt-4o-mini",
      });
      const err = await failureOf(client.chatJson("sys", "usr"));
      expect(err.message).toContain("503");
    } finally {
      server.stop(true);
    }
  });
});

describe("CaptureService.ingestCapture", () => {
  let store: MindStore;

  beforeEach(() => {
    store = new MindStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  test("rejects empty capture text without writing anything", async () => {
    const { llm, calls } = scriptedLlm(["{}"]);
    const service = CaptureService(store, llm);
    const err = await failureOf(service.ingestCapture({ text: "   ", source: "web" }));
    expect(err.message).toMatch(/empty/);
    expect(calls).toHaveLength(0);
    expect(store.getExportJson().captures).toEqual([]);
    expect(store.listSnapshots()).toEqual([]);
  });

  test("on an empty board creates nodes, resolves temp_id edges and proposal payloads, and snapshots", async () => {
    const analysis = {
      nodes_to_add: [{ temp_id: "t1", title: "Idea one", body: "First idea body" }],
      edges_to_add: [],
      proposals: [
        {
          op: "create_cluster",
          reason: "The capture starts a theme",
          payload: { title: "Theme", summary: "New theme", node_ids: ["t1"] },
        },
      ],
    };
    const { llm, calls } = scriptedLlm([JSON.stringify(analysis)]);
    const service = CaptureService(store, llm);

    const result = await service.ingestCapture({ text: "I should sketch a lamp", source: "phone" });
    expect(result.fallback).toBe(false);
    expect(result.capture.source).toBe("phone");
    expect(result.capture.raw_text).toBe("I should sketch a lamp");
    expect(result.nodes).toHaveLength(1);
    expect(result.edges).toEqual([]);
    expect(result.proposals).toHaveLength(1);

    const node = result.nodes[0]!;
    expect(node.title).toBe("Idea one");
    expect(node.body).toBe("First idea body");
    expect(node.capture_ids).toEqual([result.capture.id]);
    expect(result.proposals?.[0]?.op).toBe("create_cluster");
    expect(result.proposals?.[0]?.capture_id).toBe(result.capture.id);
    expect(result.proposals?.[0]?.payload.node_ids).toEqual([node.id]);
    expect(result.proposals?.[0]?.status).toBe("pending");

    const graph = store.getGraph();
    expect(graph.nodes.map((item) => item.id)).toEqual([node.id]);
    expect(graph.captures.map((item) => item.id)).toEqual([result.capture.id]);
    expect(graph.proposals).toHaveLength(1);

    const snapshots = store.listSnapshots();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.actor).toBe("llm_auto_add");
    expect(snapshots[0]?.summary).toBe("Captured: I should sketch a lamp");

    expect(calls[0]?.systemPrompt).toBe(CAPTURE_SYSTEM_PROMPT);
    expect(calls[0]?.userPrompt).toContain("I should sketch a lamp");
    expect(calls[0]?.userPrompt).toContain("Existing board JSON");
  });

  test("populated board: places near hint without overlap, resolves edges, leaves pinned nodes untouched", async () => {
    const anchor = store.createNode({ title: "anchor", body: "anchor body", x: 0, y: 0, pinned: true });
    const crowded = store.createNode({ title: "crowded", body: "crowded body", x: 280, y: 40 });
    const cluster = store.createCluster({ title: "Anchor theme", node_ids: [anchor.id] });
    const anchorBefore = store.getGraph().nodes.find((node) => node.id === anchor.id)!;

    const analysis = {
      nodes_to_add: [
        { temp_id: "t1", title: "Related idea", body: "Related body", near_node_id: anchor.id },
      ],
      edges_to_add: [
        { from_ref: "t1", to_node_id: anchor.id, relation: "supports", reason: "Related idea supports anchor" },
        { from_ref: "t1", to_node_id: "node_does_not_exist", relation: "manual", reason: "skip me" },
      ],
      proposals: [
        {
          op: "add_to_cluster",
          reason: "Adds to the theme",
          payload: { cluster_id: cluster.id, node_ids: ["t1"] },
        },
      ],
    };
    const { llm } = scriptedLlm([JSON.stringify(analysis)]);
    const service = CaptureService(store, llm);

    const result = await service.ingestCapture({ text: "Another related thought", source: "watch" });
    expect(result.fallback).toBe(false);
    expect(result.nodes).toHaveLength(1);
    expect(result.edges).toHaveLength(1);
    expect(result.proposals[0]?.payload.node_ids).toEqual([result.nodes[0]!.id]);

    const created = result.nodes[0]!;
    expect(distance(created.x, created.y, anchor.x, anchor.y)).toBeGreaterThanOrEqual(180);
    expect(distance(created.x, created.y, crowded.x, crowded.y)).toBeGreaterThanOrEqual(180);

    expect(result.edges[0]?.from_node_id).toBe(created.id);
    expect(result.edges[0]?.to_node_id).toBe(anchor.id);
    expect(result.edges[0]?.relation).toBe("supports");

    const graph = store.getGraph();
    const anchorAfter = graph.nodes.find((node) => node.id === anchor.id);
    expect(anchorAfter).toEqual(anchorBefore);

    expect(store.listSnapshots()[0]?.actor).toBe("llm_auto_add");
  });

  test("persists LLM edge strengths 1, 2, and 3, defaults omitted strength to 2, and includes strength in the prompt board", async () => {
    const a = store.createNode({ title: "Anchor A", body: "a", x: 0, y: 0 });
    const b = store.createNode({ title: "Anchor B", body: "b", x: 320, y: 0 });
    const c = store.createNode({ title: "Anchor C", body: "c", x: 640, y: 0 });
    const existingEdge = store.createEdge({
      from_node_id: b.id,
      to_node_id: c.id,
      relation: "supports",
      reason: "existing strong edge",
      strength: 3,
    });

    const analysis = {
      nodes_to_add: [{ temp_id: "t1", title: "New idea", body: "New idea body" }],
      edges_to_add: [
        { from_ref: "t1", to_node_id: a.id, relation: "supports", reason: "loose spark", strength: 1 },
        { from_ref: "t1", to_node_id: b.id, relation: "combines_with", reason: "solid connection", strength: 2 },
        { from_ref: "t1", to_node_id: c.id, relation: "same_pattern", reason: "core link", strength: 3 },
        { from_ref: "t1", to_node_id: a.id, relation: "manual", reason: "omitted strength" },
      ],
      proposals: [],
    };
    const { llm, calls } = scriptedLlm([JSON.stringify(analysis)]);
    const service = CaptureService(store, llm);

    const result = await service.ingestCapture({ text: "Strength aware thought", source: "web" });
    expect(result.fallback).toBe(false);
    expect(result.edges).toHaveLength(4);
    expect(result.edges.map((edge) => edge.strength).sort()).toEqual([1, 2, 2, 3]);
    expect(result.edges.find((edge) => edge.relation === "supports")?.strength).toBe(1);
    expect(result.edges.find((edge) => edge.relation === "combines_with")?.strength).toBe(2);
    expect(result.edges.find((edge) => edge.relation === "same_pattern")?.strength).toBe(3);
    expect(result.edges.find((edge) => edge.relation === "manual")?.strength).toBe(2);

    const graphEdges = store.getGraph().edges;
    expect(graphEdges.map((edge) => edge.strength).sort()).toEqual([1, 2, 2, 3, 3]);
    expect(graphEdges.find((edge) => edge.id === existingEdge.id)?.strength).toBe(3);

    expect(calls[0]?.userPrompt).toContain(existingEdge.id);
    expect(calls[0]?.userPrompt).toContain('"strength":3');
  });

  test("deterministic placement near a node whose ideal slot is occupied", async () => {
    const anchor = store.createNode({ title: "anchor", body: "anchor", x: 0, y: 0 });
    store.createNode({ title: "blocker", body: "blocker", x: 280, y: 40 });

    const analysis = {
      nodes_to_add: [{ temp_id: "t1", title: "Placed", body: "Placed", near_node_id: anchor.id }],
      edges_to_add: [],
      proposals: [],
    };
    const first = CaptureService(store, scriptedLlm([JSON.stringify(analysis)]).llm);
    const firstResult = await first.ingestCapture({ text: "first", source: "web" });
    const placed = firstResult.nodes[0]!;

    const nodes = store.getGraph().nodes;
    for (const node of nodes) {
      if (node.id === placed.id) continue;
      expect(distance(node.x, node.y, placed.x, placed.y)).toBeGreaterThanOrEqual(180);
    }
  });

  test("degrades to a raw fallback node when the LLM throws", async () => {
    const { llm, calls } = throwingLlm("connection refused");
    const service = CaptureService(store, llm);
    const result = await service.ingestCapture({ text: "Raw thought survives", source: "web" });

    expect(result.fallback).toBe(true);
    expect(result.edges).toEqual([]);
    expect(result.proposals).toEqual([]);
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]?.title).toBe("Raw thought survives");
    expect(result.nodes[0]?.body).toBe("Raw thought survives");
    expect(result.nodes[0]?.meta.llm_fallback).toBe(true);
    expect(String(result.nodes[0]?.meta.llm_error)).toContain("connection refused");
    expect(result.capture.raw_text).toBe("Raw thought survives");

    const graph = store.getGraph();
    expect(graph.captures.map((item) => item.id)).toEqual([result.capture.id]);
    expect(graph.nodes).toHaveLength(1);
    expect(store.listSnapshots()[0]?.actor).toBe("llm_auto_add");
    expect(calls).toHaveLength(1);
  });

  test("degrades to a raw fallback node on malformed JSON or schema violations", async () => {
    const malformed = CaptureService(store, scriptedLlm(["this is not json"]).llm);
    const malformedResult = await malformed.ingestCapture({ text: "Malformed reply thought", source: "web" });
    expect(malformedResult.fallback).toBe(true);
    expect(String(malformedResult.nodes[0]?.meta.llm_error)).toContain("JSON");

    const emptyNodes = CaptureService(store, scriptedLlm([JSON.stringify({ nodes_to_add: [] })]).llm);
    const schemaResult = await emptyNodes.ingestCapture({ text: "Schema violation thought", source: "web" });
    expect(schemaResult.fallback).toBe(true);
    expect(schemaResult.nodes[0]?.title).toBe("Schema violation thought");
  });

  test("auto-creates a cluster for unclustered nodes, tags themes, and auto-pulls positions", async () => {
    const seedA = store.createNode({ title: "Lamp sketch", body: "a", x: 0, y: 0, themes: ["Form"] });
    const seedB = store.createNode({ title: "Light study", body: "b", x: 300, y: 0 });
    const anchor = store.createNode({ title: "Anchored idea", body: "p", x: 600, y: 0, pinned: true });
    const existingCluster = store.createCluster({ title: "Existing", node_ids: [anchor.id] });

    const analysis = {
      nodes_to_add: [
        { temp_id: "t1", title: "Lamp photos", body: "Shoot the lamp at dusk", themes: ["Media", "Form"], near_node_id: seedA.id },
      ],
      edges_to_add: [
        { from_ref: "t1", to_node_id: seedA.id, relation: "same_pattern", reason: "Same lamp study" },
      ],
      clusters_to_create: [
        { temp_id: "c1", title: "Light & Form", summary: "Lamp work", node_ids: ["t1", seedA.id, seedB.id, anchor.id] },
      ],
      theme_updates: [{ node_id: seedB.id, add_themes: ["Media", "media"] }],
      proposals: [],
    };
    const service = CaptureService(store, scriptedLlm([JSON.stringify(analysis)]).llm);

    const result = await service.ingestCapture({ text: "Lamp photoshoot", source: "web" });
    const graph = store.getGraph();
    const cluster = graph.clusters.find((item) => item.title === "Light & Form");
    expect(cluster).toBeDefined();

    const members = graph.nodes
      .filter((node) => node.cluster_id === cluster!.id)
      .map((node) => node.id)
      .sort();
    // The already-clustered anchor is never stolen into the fresh cluster.
    expect(members).toEqual([seedA.id, seedB.id, result.nodes[0]!.id].sort());
    expect(graph.nodes.find((node) => node.id === anchor.id)?.cluster_id).toBe(existingCluster.id);
    expect(result.nodes[0]?.themes).toEqual(["Media", "Form"]);
    expect(graph.nodes.find((node) => node.id === seedB.id)?.themes).toEqual(["Media"]);

    const anchorAfter = graph.nodes.find((node) => node.id === anchor.id)!;
    expect([anchorAfter.x, anchorAfter.y]).toEqual([600, 0]);
    const seedAAfter = graph.nodes.find((node) => node.id === seedA.id)!;
    const seedBAfter = graph.nodes.find((node) => node.id === seedB.id)!;
    expect(
      distance(seedA.x, seedA.y, seedAAfter.x, seedAAfter.y) + distance(seedB.x, seedB.y, seedBAfter.x, seedBAfter.y),
    ).toBeGreaterThan(0);

    expect(store.listSnapshots()[0]?.actor).toBe("llm_auto_add");
    expect(store.listSnapshots()[0]?.summary).toBe("Captured: Lamp photoshoot");
  });
});

describe("CaptureService.ingestSource", () => {
  let store: MindStore;

  beforeEach(() => {
    store = new MindStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  test("creates a source node with preview, readable text, LLM links, and attachment near the anchor", async () => {
    const anchor = store.createNode({ title: "Anchor idea", body: "anchor body", x: 0, y: 0, pinned: true });
    const analysis = {
      nodes_to_add: [
        {
          temp_id: "t1",
          title: "LLM Source Title",
          body: "LLM summary body",
          themes: ["Research"],
          near_node_id: anchor.id,
        },
      ],
      edges_to_add: [
        { from_ref: "t1", to_node_id: anchor.id, relation: "supports", reason: "Source supports anchor" },
      ],
      clusters_to_create: [],
      theme_updates: [],
      proposals: [],
    };
    const { llm, calls } = scriptedLlm([JSON.stringify(analysis)]);
    const service = CaptureService(store, llm);
    const seen: Array<{ url: string; init?: RequestInit }> = [];

    await withMockFetch(
      async (url, init) => {
        seen.push({ url, ...(init !== undefined ? { init } : {}) });
        return new Response(SOURCE_HTML, { status: 200, headers: { "content-type": "text/html" } });
      },
      async () => {
        const result = await service.ingestSource({
          url: "https://93.184.216.34/article",
          note: "my note",
          attach_to_node_id: anchor.id,
          source: "phone",
        });

        expect(result.reused).toBe(false);
        expect(result.fallback).toBe(false);
        expect(result.capture?.source).toBe("phone");
        expect(result.capture?.raw_text).toBe("https://93.184.216.34/article\nmy note");
        const capture = result.capture!;

        const node = result.node;
        expect(node.kind).toBe("source");
        expect(node.title).toBe("LLM Source Title");
        expect(node.body).toBe("LLM summary body");
        expect(node.themes).toEqual(["Research"]);
        expect(node.capture_ids).toEqual([capture.id]);
        expect(node.source?.url).toBe("https://93.184.216.34/article");
        expect(node.source?.domain).toBe("93.184.216.34");
        expect(node.source?.description).toBe("Source description");
        expect(node.source?.image_url).toBe("https://93.184.216.34/cover.png");
        expect(node.source?.favicon_url).toBe("https://93.184.216.34/favicon.png");
        expect(node.source?.extracted_text).toContain("Focused work builds durable understanding");
        expect(node.source?.fetch_error).toBeNull();
        expect([node.x, node.y]).toEqual([280, 40]);

        const llmEdge = result.edges.find(
          (edge) => edge.from_node_id === node.id && edge.to_node_id === anchor.id && edge.relation === "supports",
        );
        expect(llmEdge?.reason).toBe("Source supports anchor");
        const attachEdge = result.edges.find(
          (edge) =>
            edge.from_node_id === anchor.id &&
            edge.to_node_id === node.id &&
            edge.relation === "part_of" &&
            edge.reason === "Attached source",
        );
        expect(attachEdge).toBeDefined();

        expect(store.listSnapshots()[0]?.actor).toBe("llm_auto_add");
        expect(store.listSnapshots()[0]?.summary).toBe("Captured source: LLM Source Title");

        expect(calls).toHaveLength(1);
        expect(calls[0]?.systemPrompt).toBe(CAPTURE_SYSTEM_PROMPT);
        expect(calls[0]?.userPrompt).toContain("https://93.184.216.34/article");
        expect(calls[0]?.userPrompt).toContain("Source description");
        expect(calls[0]?.userPrompt).toContain("my note");
        expect(calls[0]?.userPrompt).toContain("Focused work builds durable understanding");
        expect(calls[0]?.tier).toBe("fast");
        expect(calls[0]?.maxTokens).toBe(65536);

        expect(seen).toHaveLength(1);
        expect(seen[0]?.init?.redirect).toBe("manual");
        const headers = seen[0]?.init?.headers as Record<string, string> | undefined;
        expect(headers?.["User-Agent"]).toBe("mind-bot/1.0 (+https://github.com/WynnD/mind)");
      },
    );
  });

  test("reuses an active source for the same normalized URL and attaches it without fetching or calling the LLM", async () => {
    const idea = store.createNode({ title: "Idea", body: "idea body", x: 0, y: 0 });
    const existing = store.createNode({
      title: "Existing source",
      body: "summary",
      kind: "source",
      source: {
        url: "https://example.com/post/",
        domain: "example.com",
        site_name: null,
        description: null,
        image_url: null,
        favicon_url: null,
        extracted_text: null,
        fetched_at: "2026-01-01T00:00:00.000Z",
        fetch_error: null,
      },
      x: 300,
      y: 0,
    });
    const { llm, calls } = scriptedLlm(["{}"]);
    const service = CaptureService(store, llm);
    let fetched = false;

    await withMockFetch(
      async () => {
        fetched = true;
        throw new Error("fetch should not run for reused sources");
      },
      async () => {
        const attached = await service.ingestSource({
          url: "https://EXAMPLE.com/post#fragment",
          attach_to_node_id: idea.id,
        });
        expect(fetched).toBe(false);
        expect(calls).toHaveLength(0);
        expect(attached.reused).toBe(true);
        expect(attached.fallback).toBe(false);
        expect(attached.node.id).toBe(existing.id);
        expect(attached.capture).toBeUndefined();
        expect(attached.proposals).toEqual([]);
        expect(attached.edges).toHaveLength(1);
        expect(attached.edges[0]?.from_node_id).toBe(idea.id);
        expect(attached.edges[0]?.to_node_id).toBe(existing.id);
        expect(attached.edges[0]?.relation).toBe("part_of");
        expect(attached.edges[0]?.reason).toBe("Attached source");
        expect(store.listSnapshots()[0]?.actor).toBe("user");
        expect(store.listSnapshots()[0]?.summary).toBe("Attached source: Existing source");
        expect(store.getGraph().nodes).toHaveLength(2);

        const snapshotsBefore = store.listSnapshots().length;
        const plainReuse = await service.ingestSource({ url: "https://example.com/post" });
        expect(plainReuse.reused).toBe(true);
        expect(plainReuse.node.id).toBe(existing.id);
        expect(plainReuse.edges).toEqual([]);
        expect(store.listSnapshots()).toHaveLength(snapshotsBefore);
      },
    );
  });

  test("degrades to a preview-backed source node with attachment edge when the LLM fails", async () => {
    const anchor = store.createNode({ title: "Anchor", body: "anchor", x: 0, y: 0 });
    const { llm } = throwingLlm("connection refused");
    const service = CaptureService(store, llm);

    await withMockFetch(
      async () => new Response(SOURCE_HTML, { status: 200 }),
      async () => {
        const result = await service.ingestSource({
          url: "https://93.184.216.34/fallback",
          attach_to_node_id: anchor.id,
        });
        expect(result.reused).toBe(false);
        expect(result.fallback).toBe(true);
        expect(result.node.kind).toBe("source");
        expect(result.node.title).toBe("Source Title");
        expect(result.node.body).toBe("Source description");
        expect(result.node.source?.extracted_text).toContain("Focused work");
        expect(result.node.source?.image_url).toBe("https://93.184.216.34/cover.png");
        expect(result.node.meta.llm_fallback).toBe(true);
        expect(String(result.node.meta.llm_error)).toContain("connection refused");
        expect(result.proposals).toEqual([]);
        expect(result.edges).toHaveLength(1);
        expect(result.edges[0]?.from_node_id).toBe(anchor.id);
        expect(result.edges[0]?.to_node_id).toBe(result.node.id);
        expect(result.edges[0]?.relation).toBe("part_of");
        expect(store.listSnapshots()[0]?.actor).toBe("llm_auto_add");
      },
    );
  });

  test("ingestCapture delegates bare URLs and URL+note inputs to ingestSource", async () => {
    const analysis = {
      nodes_to_add: [{ temp_id: "t1", title: "Captured Source", body: "Captured body", themes: ["Links"] }],
      edges_to_add: [],
      clusters_to_create: [],
      theme_updates: [],
      proposals: [],
    };
    const { llm, calls } = scriptedLlm([JSON.stringify(analysis), JSON.stringify(analysis)]);
    const service = CaptureService(store, llm);
    const fetchedUrls: string[] = [];

    await withMockFetch(
      async (url) => {
        fetchedUrls.push(url);
        return new Response(SOURCE_HTML, { status: 200 });
      },
      async () => {
        const bare = await service.ingestCapture({ text: "https://93.184.216.34/one", source: "web" });
        expect(bare.fallback).toBe(false);
        expect(bare.capture.raw_text).toBe("https://93.184.216.34/one");
        expect(bare.nodes).toHaveLength(1);
        expect(bare.nodes[0]?.kind).toBe("source");
        expect(bare.nodes[0]?.capture_ids).toEqual([bare.capture.id]);
        expect(bare.edges).toEqual([]);
        expect(calls).toHaveLength(1);
        expect(fetchedUrls).toEqual(["https://93.184.216.34/one"]);

        const withNote = await service.ingestCapture({
          text: "https://93.184.216.34/two read this later",
          source: "phone",
        });
        expect(withNote.fallback).toBe(false);
        expect(withNote.capture.source).toBe("phone");
        expect(withNote.capture.raw_text).toBe("https://93.184.216.34/two\nread this later");
        expect(withNote.nodes[0]?.kind).toBe("source");
        expect(calls).toHaveLength(2);
        expect(calls[1]?.userPrompt).toContain("read this later");
        expect(fetchedUrls).toEqual(["https://93.184.216.34/one", "https://93.184.216.34/two"]);
      },
    );
  });

  test("caps extracted text excerpt fed to the LLM at 3000 characters", async () => {
    const body = "A".repeat(4000);
    const html = `<html><head><meta property="og:title" content="Long"></head><body><article><p>${body}</p></article></body></html>`;
    const analysis = {
      nodes_to_add: [{ temp_id: "t1", title: "Long source", body: "Summary", themes: [] }],
      edges_to_add: [],
      clusters_to_create: [],
      theme_updates: [],
      proposals: [],
    };
    const { llm, calls } = scriptedLlm([JSON.stringify(analysis)]);
    const service = CaptureService(store, llm);

    await withMockFetch(
      async () => new Response(html, { status: 200 }),
      async () => {
        const result = await service.ingestSource({ url: "https://93.184.216.34/long" });
        expect(result.node.kind).toBe("source");
        expect(result.node.source?.extracted_text).toBe(body);
        expect(calls[0]?.userPrompt).toContain("A".repeat(3000));
        expect(calls[0]?.userPrompt).not.toContain("A".repeat(3001));
      },
    );
  });

  test("rejects SSRF private IPs and invalid URLs before writing anything", async () => {
    const { llm, calls } = scriptedLlm(["{}"]);
    const service = CaptureService(store, llm);
    let fetched = false;

    await withMockFetch(
      async () => {
        fetched = true;
        return new Response("never", { status: 200 });
      },
      async () => {
        const ssrfErr = await failureOf(service.ingestSource({ url: "http://192.168.1.10/admin" }));
        expect(ssrfErr.message).toBe("Blocked non-public URL");
        const schemeErr = await failureOf(service.ingestSource({ url: "ftp://example.com/article" }));
        expect(schemeErr.message).toContain("http or https");
        const localhostErr = await failureOf(service.ingestSource({ url: "http://localhost:8080/" }));
        expect(localhostErr.message).toBe("Blocked non-public URL");
      },
    );

    expect(fetched).toBe(false);
    expect(calls).toHaveLength(0);
    expect(store.getExportJson().captures).toEqual([]);
    expect(store.getExportJson().nodes).toEqual([]);
    expect(store.listSnapshots()).toEqual([]);
  });
});

describe("CaptureService.organizeBoard", () => {
  let store: MindStore;

  beforeEach(() => {
    store = new MindStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  test("groups unclustered nodes, tags multi-themes, pulls layout, queues proposals, and snapshots", async () => {
    const a = store.createNode({ title: "Camera setup", body: "a", x: 0, y: 0 });
    const b = store.createNode({ title: "Lens notes", body: "b", x: 40, y: 0 });
    const c = store.createNode({ title: "Timer", body: "c", x: 900, y: 0 });
    const existing = store.createCluster({ title: "Focus system", node_ids: [c.id] });
    const before = { a: [a.x, a.y] as [number, number], b: [b.x, b.y] as [number, number] };

    const analysis = {
      summary: "Capture gear and focus tools form two themes",
      clusters_to_create: [{ title: "Capture gear", summary: "Camera and lenses", node_ids: [a.id, b.id] }],
      cluster_assignments: [],
      node_themes: [
        { node_id: a.id, themes: ["Capture", "Gear"] },
        { node_id: b.id, themes: ["Capture"] },
        { node_id: c.id, themes: ["Focus"] },
      ],
      proposals: [
        {
          op: "add_to_cluster",
          reason: "Fold capture gear into the focus system once the user approves",
          payload: { cluster_id: existing.id, node_ids: [a.id, b.id] },
        },
      ],
    };
    const { llm, calls } = scriptedLlm([JSON.stringify(analysis)]);
    const service = CaptureService(store, llm);

    const result = await service.organizeBoard();
    expect(result.created_clusters).toBe(1);
    expect(result.assigned_count).toBe(2);
    expect(result.tagged_count).toBe(3);
    expect(result.summary).toContain("Capture gear");
    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0]?.op).toBe("add_to_cluster");
    expect(result.proposals[0]?.status).toBe("pending");

    const graph = result.graph;
    const cluster = graph.clusters.find((item) => item.title === "Capture gear");
    expect(cluster).toBeDefined();
    expect(
      graph.nodes
        .filter((node) => node.cluster_id === cluster!.id)
        .map((node) => node.id)
        .sort(),
    ).toEqual([a.id, b.id].sort());
    expect(graph.nodes.find((node) => node.id === c.id)?.cluster_id).toBe(existing.id);
    expect(graph.nodes.find((node) => node.id === a.id)?.themes).toEqual(["Capture", "Gear"]);
    expect(graph.nodes.find((node) => node.id === b.id)?.themes).toEqual(["Capture"]);

    const movedA = graph.nodes.find((node) => node.id === a.id)!;
    const movedB = graph.nodes.find((node) => node.id === b.id)!;
    expect([movedA.x, movedA.y]).not.toEqual(before.a);
    expect([movedB.x, movedB.y]).not.toEqual(before.b);

    const snapshots = store.listSnapshots();
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]?.actor).toBe("llm_auto_add");
    expect(snapshots[0]?.summary).toBe("Found themes: Capture gear and focus tools form two themes");
    expect(snapshots[1]?.actor).toBe("user");
    expect(snapshots[1]?.summary).toBe("Before Find Themes");

    expect(calls[0]?.systemPrompt).toBe(ORGANIZE_SYSTEM_PROMPT);
    expect(calls[0]?.userPrompt).toContain("Full board JSON");
    expect(calls[0]?.tier).toBe("thinking");
  });

  test("assigns only unclustered nodes into existing clusters and skips one-node auto-clusters", async () => {
    const free = store.createNode({ title: "Free idea", body: "free", x: 0, y: 0 });
    const taken = store.createNode({ title: "Taken idea", body: "taken", x: 200, y: 0 });
    const existing = store.createCluster({ title: "Existing", node_ids: [taken.id] });

    const analysis = {
      summary: "One free idea joins the existing theme",
      clusters_to_create: [{ title: "Too small", summary: "", node_ids: [free.id, taken.id] }],
      cluster_assignments: [
        { node_id: free.id, cluster_id: existing.id },
        { node_id: taken.id, cluster_id: existing.id },
      ],
      node_themes: [],
      proposals: [],
    };
    const service = CaptureService(store, scriptedLlm([JSON.stringify(analysis)]).llm);

    const result = await service.organizeBoard();
    expect(result.created_clusters).toBe(0);
    expect(result.assigned_count).toBe(1);
    expect(result.tagged_count).toBe(0);
    expect(result.graph.clusters.map((item) => item.title)).toEqual(["Existing"]);
    expect(result.graph.nodes.find((node) => node.id === free.id)?.cluster_id).toBe(existing.id);
    expect(result.graph.nodes.find((node) => node.id === taken.id)?.cluster_id).toBe(existing.id);
  });

  test("applies edge_strengths updates to existing edges inside the transaction and saves them in the post snapshot", async () => {
    const a = store.createNode({ title: "A", body: "a", x: 0, y: 0 });
    const b = store.createNode({ title: "B", body: "b", x: 40, y: 0 });
    const c = store.createNode({ title: "C", body: "c", x: 80, y: 0 });
    const firstEdge = store.createEdge({
      from_node_id: a.id,
      to_node_id: b.id,
      relation: "supports",
      reason: "first",
      strength: 2,
    });
    const secondEdge = store.createEdge({
      from_node_id: b.id,
      to_node_id: c.id,
      relation: "combines_with",
      reason: "second",
      strength: 1,
    });

    const analysis = {
      summary: "Re-scored the links",
      clusters_to_create: [],
      cluster_assignments: [],
      node_themes: [],
      edge_strengths: [
        { edge_id: firstEdge.id, strength: 3 },
        { edge_id: secondEdge.id, strength: 2 },
        { edge_id: "edge_missing", strength: 3 },
      ],
      proposals: [],
    };
    const { llm, calls } = scriptedLlm([JSON.stringify(analysis)]);
    const service = CaptureService(store, llm);

    const result = await service.organizeBoard();
    expect(result.graph.edges.find((edge) => edge.id === firstEdge.id)?.strength).toBe(3);
    expect(result.graph.edges.find((edge) => edge.id === secondEdge.id)?.strength).toBe(2);
    expect(result.graph.edges).toHaveLength(2);

    expect(calls[0]?.userPrompt).toContain(firstEdge.id);
    expect(calls[0]?.userPrompt).toContain('"strength":2');

    const latestSnapshot = store.listSnapshots()[0]!;
    expect(latestSnapshot.summary).toBe("Found themes: Re-scored the links");
    const snapshotDetail = store.getSnapshotDetail(latestSnapshot.id);
    expect(snapshotDetail?.state.edges.find((edge) => edge.id === firstEdge.id)?.strength).toBe(3);
    expect(snapshotDetail?.state.edges.find((edge) => edge.id === secondEdge.id)?.strength).toBe(2);
  });

  test("refines active idea cards and active clusters only, inside the transaction with snapshot support", async () => {
    const idea = store.createNode({
      title: "SideApp was useful, but being useful doesn't mean worth building or worth paying for",
      body: "The user says SideApp was useful, but being useful does not make it worth building or paying for.",
      x: 0,
      y: 0,
    });
    const source = store.createNode({
      title: "FeedReader is too overwhelming",
      body: "The user says FeedReader is too overwhelming.",
      kind: "source",
      x: 200,
      y: 0,
    });
    const archivedIdea = store.createNode({ title: "Archived long title", body: "The user thinks old", x: 400, y: 0 });
    store.archiveNode(archivedIdea.id);

    const activeCluster = store.createCluster({
      title: "Tooling judgement",
      summary: "The user's thoughts on whether tools are worth it",
      node_ids: [idea.id, source.id],
    });
    const archivedCluster = store.createCluster({ title: "Old theme", summary: "The user's old theme" });
    store.archiveCluster(archivedCluster.id);

    const analysis = {
      summary: "Refined cards to direct voice",
      clusters_to_create: [],
      cluster_assignments: [],
      node_themes: [],
      edge_strengths: [],
      node_refinements: [
        {
          node_id: idea.id,
          title: "Useful ≠ worth paying for",
          body: "I found SideApp useful, but usefulness alone does not justify building or paying for it.",
        },
        {
          node_id: source.id,
          title: "Source rewrite attempt",
          body: "Source cards must never be refined.",
        },
        {
          node_id: archivedIdea.id,
          title: "Archived rewrite attempt",
          body: "Archived idea cards must never be refined.",
        },
        {
          node_id: "node_missing",
          title: "Unknown rewrite attempt",
          body: "Unknown node ids are ignored.",
        },
      ],
      cluster_refinements: [
        {
          cluster_id: activeCluster.id,
          title: "Tool judgment",
          summary: "Usefulness alone does not make a tool worth building or paying for.",
        },
        {
          cluster_id: archivedCluster.id,
          title: "Archived cluster rewrite attempt",
          summary: "Archived clusters must never be refined.",
        },
        {
          cluster_id: "clu_missing",
          title: "Unknown cluster rewrite attempt",
          summary: "Unknown cluster ids are ignored.",
        },
      ],
      proposals: [],
    };
    const { llm, calls } = scriptedLlm([JSON.stringify(analysis)]);
    const service = CaptureService(store, llm);

    const result = await service.organizeBoard();
    expect(result.refined_count).toBe(2);

    const graph = result.graph;
    const refinedIdea = graph.nodes.find((node) => node.id === idea.id)!;
    expect(refinedIdea.title).toBe("Useful ≠ worth paying for");
    expect(refinedIdea.body).toBe(
      "I found SideApp useful, but usefulness alone does not justify building or paying for it.",
    );
    const untouchedSource = graph.nodes.find((node) => node.id === source.id)!;
    expect(untouchedSource.title).toBe("FeedReader is too overwhelming");
    expect(untouchedSource.body).toBe("The user says FeedReader is too overwhelming.");
    expect(graph.clusters.find((cluster) => cluster.id === activeCluster.id)?.title).toBe("Tool judgment");
    expect(graph.clusters.find((cluster) => cluster.id === activeCluster.id)?.summary).toBe(
      "Usefulness alone does not make a tool worth building or paying for.",
    );

    const fullGraph = store.getGraph(true);
    expect(fullGraph.nodes.find((node) => node.id === archivedIdea.id)?.title).toBe("Archived long title");
    expect(fullGraph.clusters.find((cluster) => cluster.id === archivedCluster.id)?.title).toBe("Old theme");

    expect(calls[0]?.systemPrompt).toBe(ORGANIZE_SYSTEM_PROMPT);
    expect(calls[0]?.userPrompt).toContain('"kind":"idea"');
    expect(calls[0]?.userPrompt).toContain('"kind":"source"');

    const snapshots = store.listSnapshots();
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]?.actor).toBe("llm_auto_add");
    expect(snapshots[0]?.summary).toBe("Found themes: Refined cards to direct voice");
    expect(snapshots[1]?.actor).toBe("user");
    expect(snapshots[1]?.summary).toBe("Before Find Themes");

    const postSnapshot = store.getSnapshotDetail(snapshots[0]!.id)!;
    expect(postSnapshot.state.nodes.find((node) => node.id === idea.id)?.title).toBe("Useful ≠ worth paying for");
    expect(postSnapshot.state.clusters.find((cluster) => cluster.id === activeCluster.id)?.title).toBe(
      "Tool judgment",
    );
    const baselineSnapshot = store.getSnapshotDetail(snapshots[1]!.id)!;
    expect(baselineSnapshot.state.nodes.find((node) => node.id === idea.id)?.title).toBe(
      "SideApp was useful, but being useful doesn't mean worth building or worth paying for",
    );
    expect(baselineSnapshot.state.clusters.find((cluster) => cluster.id === activeCluster.id)?.title).toBe(
      "Tooling judgement",
    );
  });

  test("propagates LLM failure without writing a baseline or post snapshot", async () => {
    const service = CaptureService(store, throwingLlm("connection refused").llm);
    const err = await failureOf(service.organizeBoard());
    expect(err.message).toContain("connection refused");
    expect(store.listSnapshots()).toEqual([]);
  });
});

describe("CaptureService.applyTweak", () => {
  let store: MindStore;

  beforeEach(() => {
    store = new MindStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  test("applies direct actions and enqueues proposals, then snapshots", async () => {
    const a = store.createNode({ title: "A", body: "body a", x: 0, y: 0 });
    const b = store.createNode({ title: "B", body: "body b", x: 100, y: 0 });
    const cluster = store.createCluster({ title: "Old theme", node_ids: [a.id, b.id] });
    const edge = store.createEdge({ from_node_id: a.id, to_node_id: b.id, relation: "supports", reason: "old" });

    const analysis = {
      summary: "Renamed A, renamed the cluster, replaced the edge, and archived B.",
      direct_actions: [
        { action: "update_node", node_id: a.id, title: "A renamed", body: "body a v2" },
        { action: "rename_cluster", cluster_id: cluster.id, title: "New theme", summary: "fresh summary" },
        { action: "delete_edge", edge_id: edge.id },
        {
          action: "add_edge",
          from_node_id: a.id,
          to_node_id: b.id,
          relation: "manual",
          reason: "new edge",
          strength: 3,
        },
        { action: "archive_node", node_id: b.id },
      ],
      proposals: [
        {
          op: "create_cluster",
          reason: "Emergent theme",
          payload: { title: "Emergent", node_ids: [a.id] },
        },
      ],
    };
    const { llm, calls } = scriptedLlm([JSON.stringify(analysis)]);
    const service = CaptureService(store, llm);

    const result = await service.applyTweak("rename things and archive B");
    expect(result.summary).toContain("Renamed A");
    expect(result.applied_count).toBe(5);
    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0]?.op).toBe("create_cluster");
    expect(result.proposals[0]?.capture_id).toBeNull();

    const graph = result.graph;
    expect(graph.nodes.find((node) => node.id === a.id)?.title).toBe("A renamed");
    expect(graph.nodes.find((node) => node.id === a.id)?.body).toBe("body a v2");
    expect(graph.nodes.find((node) => node.id === b.id)).toBeUndefined();
    expect(graph.clusters[0]?.title).toBe("New theme");
    expect(graph.clusters[0]?.summary).toBe("fresh summary");
    expect(graph.edges).toHaveLength(0); // the fresh edge points at archived B, so the visible board hides it
    const fullGraph = store.getGraph(true);
    expect(fullGraph.edges).toHaveLength(1);
    const addedEdge = fullGraph.edges[0]!;
    expect(addedEdge.reason).toBe("new edge");
    expect(addedEdge.relation).toBe("manual");
    expect(addedEdge.strength).toBe(3);
    expect(addedEdge.id).not.toBe(edge.id);
    expect(graph.proposals).toHaveLength(1);

    expect(calls[0]?.systemPrompt).toBe(TWEAK_SYSTEM_PROMPT);
    expect(calls[0]?.userPrompt).toContain("rename things and archive B");
    expect(calls[0]?.userPrompt).toContain("Existing board JSON");
    expect(calls[0]?.userPrompt).toContain('"strength":2');

    const snapshots = store.listSnapshots();
    expect(snapshots[0]?.actor).toBe("user");
    expect(snapshots[0]?.summary).toBe("Tweak: rename things and archive B");
  });

  test("skips invalid direct action references without failing the tweak", async () => {
    const a = store.createNode({ title: "A", body: "a", x: 0, y: 0 });
    const analysis = {
      summary: "Nothing valid to apply",
      direct_actions: [
        { action: "update_node", node_id: "node_missing", title: "Ghost" },
        { action: "delete_edge", edge_id: "edge_missing" },
        { action: "archive_node", node_id: "node_missing" },
      ],
      proposals: [],
    };
    const service = CaptureService(store, scriptedLlm([JSON.stringify(analysis)]).llm);
    const result = await service.applyTweak("do the impossible");
    expect(result.applied_count).toBe(0);
    expect(result.proposals).toEqual([]);
    expect(result.graph.nodes.map((node) => node.id)).toEqual([a.id]);
    expect(store.listSnapshots()).toHaveLength(1);
  });

  test("rejects empty instructions and malformed tweak JSON", async () => {
    const { llm, calls } = scriptedLlm(["not json"]);
    const service = CaptureService(store, llm);
    const emptyErr = await failureOf(service.applyTweak("  "));
    expect(emptyErr.message).toMatch(/empty/);
    expect(calls).toHaveLength(0);
    const malformedErr = await failureOf(service.applyTweak("valid instruction"));
    expect(malformedErr.message).toContain("JSON");
    expect(store.listSnapshots()).toHaveLength(0);
  });
});
