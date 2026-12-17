import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { MindStore } from "../src/db/store";
import type { SourceMeta } from "../src/db/types";
import type { LlmClient } from "../src/llm/client";
import { CaptureService } from "../src/services/capture";
import { ResearchService, type ResearchServiceHandle } from "../src/services/research";
import { SearxngClient, type SearchClient, type SearchResult } from "../src/services/searxng";
import { fetchUrlPreview, type UrlPreviewResult } from "../src/services/url-preview";
import { createApp, type AppHandler } from "../src/server";

interface Harness {
  store: MindStore;
  app: AppHandler;
}

// Response contracts: parse at the boundary so assertions read validated values, never casts.
const SourceMetaSchema = z
  .object({
    url: z.string(),
    domain: z.string(),
    site_name: z.string().nullable(),
    description: z.string().nullable(),
    image_url: z.string().nullable(),
    favicon_url: z.string().nullable(),
    extracted_text: z.string().nullable(),
    fetched_at: z.string(),
    fetch_error: z.string().nullable(),
    read: z.boolean().optional(),
    media_kind: z.enum(["url", "image", "pdf", "audio", "video", "text"]).optional(),
    mime_type: z.string().nullable().optional(),
    file_name: z.string().nullable().optional(),
    size_bytes: z.number().nullable().optional(),
  })
  .passthrough();

const ResearchCitationSchema = z
  .object({
    url: z.string(),
    title: z.string(),
    domain: z.string(),
    node_id: z.string().nullable(),
    why_relevant: z.string(),
  })
  .passthrough();

const ResearchSolutionSchema = z
  .object({
    title: z.string(),
    summary: z.string(),
    tradeoffs: z.string(),
    citation_urls: z.array(z.string()),
  })
  .passthrough();

const ResearchBriefSchema = z
  .object({
    status: z.enum(["ready", "skipped", "error"]),
    summary: z.string(),
    solutions: z.array(ResearchSolutionSchema),
    citations: z.array(ResearchCitationSchema),
    queries: z.array(z.string()),
    generated_at: z.string(),
    auto_added_source_ids: z.array(z.string()),
    error: z.string().nullable(),
  })
  .passthrough();

const NodeSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    body: z.string(),
    status: z.string(),
    kind: z.enum(["idea", "source"]),
    source: SourceMetaSchema.nullable(),
    research: ResearchBriefSchema.nullable(),
    cluster_id: z.string().nullable(),
    themes: z.array(z.string()),
    x: z.number(),
    y: z.number(),
    pinned: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .passthrough();

const ClusterSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    summary: z.string(),
    status: z.string(),
    research: ResearchBriefSchema.nullable(),
  })
  .passthrough();

const EdgeSchema = z
  .object({
    id: z.string(),
    from_node_id: z.string(),
    to_node_id: z.string(),
    relation: z.string(),
    reason: z.string(),
    strength: z.number().int().min(1).max(3),
    status: z.string(),
  })
  .passthrough();

const ProposalSchema = z
  .object({ id: z.string(), op: z.string(), status: z.string(), payload: z.record(z.unknown()) })
  .passthrough();

const SnapshotSchema = z
  .object({ id: z.string(), created_at: z.string(), actor: z.string(), summary: z.string() })
  .passthrough();

const TaskSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    due_date: z.string().nullable(),
    status: z.enum(["todo", "done", "deleted"]),
    linked_node_ids: z.array(z.string()),
    created_at: z.string(),
    updated_at: z.string(),
    completed_at: z.string().nullable(),
    deleted_at: z.string().nullable(),
  })
  .passthrough();

const InsightSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    narrative: z.string(),
    hypothesis: z.string(),
    node_ids: z.array(z.string()),
    status: z.enum(["suggested", "saved", "dismissed"]),
    origin: z.enum(["ai", "user"]),
    promoted_node_id: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .passthrough();

const SuggestionSchema = z
  .object({
    id: z.string(),
    kind: z.enum(["question", "idea", "connection", "experiment"]),
    title: z.string(),
    body: z.string(),
    rationale: z.string(),
    node_ids: z.array(z.string()),
    insight_id: z.string().nullable(),
    status: z.enum(["pending", "accepted", "rejected"]),
    decision_reason: z.string().nullable(),
    decided_at: z.string().nullable(),
    promoted_node_id: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .passthrough();

const GraphSchema = z
  .object({
    nodes: z.array(NodeSchema),
    clusters: z.array(ClusterSchema),
    edges: z.array(EdgeSchema),
    proposals: z.array(ProposalSchema),
    captures: z.array(z.record(z.unknown())),
    snapshots: z.array(SnapshotSchema),
    tasks: z.array(TaskSchema),
    insights: z.array(InsightSchema),
    suggestions: z.array(SuggestionSchema),
    researching_ids: z.array(z.string()).optional(),
    research_enabled: z.boolean().optional(),
  })
  .passthrough();

const NodeEnvelope = z.object({ node: NodeSchema, graph: GraphSchema }).passthrough();
const ClusterEnvelope = z.object({ cluster: ClusterSchema }).passthrough();
const EdgeEnvelope = z.object({ edge: EdgeSchema }).passthrough();
const ProposalEnvelope = z.object({ proposal: ProposalSchema }).passthrough();
const TaskEnvelope = z.object({ task: TaskSchema, graph: GraphSchema }).passthrough();

const CaptureEnvelope = z
  .object({
    capture: z
      .object({ id: z.string(), created_at: z.string(), source: z.string(), raw_text: z.string() })
      .passthrough(),
    nodes: z.array(NodeSchema),
    edges: z.array(EdgeSchema),
    proposals: z.array(ProposalSchema),
    fallback: z.boolean(),
    graph: GraphSchema,
  })
  .passthrough();

const SourceEnvelope = z
  .object({
    capture: z
      .object({ id: z.string(), created_at: z.string(), source: z.string(), raw_text: z.string() })
      .passthrough()
      .optional(),
    node: NodeSchema,
    edges: z.array(EdgeSchema),
    proposals: z.array(ProposalSchema),
    reused: z.boolean(),
    fallback: z.boolean(),
    graph: GraphSchema,
  })
  .passthrough();

const RestoreEnvelope = z.object({ snapshot: SnapshotSchema, graph: GraphSchema }).passthrough();

const ResearchNodeEnvelope = z
  .object({ brief: ResearchBriefSchema.nullable(), added_sources: z.array(NodeSchema), graph: GraphSchema })
  .passthrough();

const DismissNodeResearchEnvelope = z
  .object({ node: NodeSchema, archived_source_ids: z.array(z.string()), graph: GraphSchema })
  .passthrough();

const ResearchClusterEnvelope = z
  .object({ brief: ResearchBriefSchema.nullable(), added_sources: z.array(NodeSchema), graph: GraphSchema })
  .passthrough();

const ResearchStartEnvelope = z
  .object({
    started: z.boolean().optional(),
    brief: ResearchBriefSchema.nullable().optional(),
    added_sources: z.array(NodeSchema).optional(),
    graph: GraphSchema,
  })
  .passthrough();

const DismissClusterResearchEnvelope = z
  .object({ cluster: ClusterSchema, archived_source_ids: z.array(z.string()), graph: GraphSchema })
  .passthrough();

const MediaUploadEnvelope = z
  .object({
    capture: z
      .object({ id: z.string(), created_at: z.string(), source: z.string(), raw_text: z.string() })
      .passthrough(),
    node: NodeSchema,
    edges: z.array(EdgeSchema),
    proposals: z.array(ProposalSchema),
    fallback: z.boolean(),
    graph: GraphSchema,
  })
  .passthrough();

const SnapshotDetailSchema = z
  .object({
    snapshot: SnapshotSchema,
    state: z
      .object({
        captures: z.array(z.record(z.unknown())),
        clusters: z.array(ClusterSchema),
        nodes: z.array(NodeSchema),
        edges: z.array(EdgeSchema),
        proposals: z.array(ProposalSchema),
        tasks: z.array(TaskSchema),
        insights: z.array(InsightSchema),
        suggestions: z.array(SuggestionSchema),
      })
      .passthrough(),
  })
  .passthrough();

const TweakEnvelope = z
  .object({
    summary: z.string(),
    applied_count: z.number(),
    proposals: z.array(ProposalSchema),
    graph: GraphSchema,
  })
  .passthrough();

const PositionsEnvelope = z.object({ updated: z.number(), graph: GraphSchema }).passthrough();

const OrganizeEnvelope = z
  .object({
    summary: z.string(),
    created_clusters: z.number(),
    assigned_count: z.number(),
    tagged_count: z.number(),
    proposals: z.array(ProposalSchema),
    graph: GraphSchema,
  })
  .passthrough();

const ApproveEnvelope = z
  .object({ proposal: ProposalSchema, snapshot: SnapshotSchema, graph: GraphSchema })
  .passthrough();

const ExportEnvelope = z
  .object({
    exported_at: z.string(),
    captures: z.array(z.record(z.unknown())),
    clusters: z.array(ClusterSchema),
    nodes: z.array(NodeSchema),
    edges: z.array(EdgeSchema),
    proposals: z.array(ProposalSchema),
    tasks: z.array(z.record(z.unknown())),
    insights: z.array(InsightSchema),
    suggestions: z.array(SuggestionSchema),
  })
  .passthrough();

function offlineLlm(): LlmClient {
  return {
    async chatJson() {
      throw new Error("offline test");
    },
  };
}

function scriptedLlm(responses: string[]): LlmClient {
  let index = 0;
  return {
    async chatJson() {
      const response = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (response === undefined) throw new Error("scriptedLlm: no response scripted");
      return response;
    },
  };
}

function harness(options?: {
  captureToken?: string;
  authPassword?: string;
  sessionSecret?: string;
  staticDir?: string;
  mediaDir?: string;
  backupDir?: string;
  llm?: LlmClient;
  researchServiceFactory?: (store: MindStore) => ResearchServiceHandle;
}): Harness {
  const store = new MindStore(":memory:");
  const llm = options?.llm ?? offlineLlm();
  const captureService = CaptureService(store, llm);
  const researchService = options?.researchServiceFactory?.(store);
  const app = createApp({
    store,
    captureService,
    ...(researchService !== undefined ? { researchService } : {}),
    ...(options?.captureToken !== undefined ? { captureToken: options.captureToken } : {}),
    ...(options?.authPassword !== undefined ? { authPassword: options.authPassword } : {}),
    ...(options?.sessionSecret !== undefined ? { sessionSecret: options.sessionSecret } : {}),
    ...(options?.staticDir !== undefined ? { staticDir: options.staticDir } : {}),
    ...(options?.mediaDir !== undefined ? { mediaDir: options.mediaDir } : {}),
    ...(options?.backupDir !== undefined ? { backupDir: options.backupDir } : {}),
  });
  return { store, app };
}

function previewResultFor(url: string, title: string): UrlPreviewResult {
  const parsed = new URL(url);
  const source: SourceMeta = {
    url,
    domain: parsed.hostname,
    site_name: null,
    description: null,
    image_url: null,
    favicon_url: null,
    extracted_text: "Grounded technical content about systems and tooling. ".repeat(4),
    fetched_at: "2026-01-01T00:00:00.000Z",
    fetch_error: null,
  };
  return { title, source };
}

function searchClientReturning(results: SearchResult[], configured = true): SearchClient {
  return {
    isConfigured: () => configured,
    async search() {
      return results;
    },
  };
}

async function waitForResearchIdle(service: ResearchServiceHandle, attempts = 200): Promise<void> {
  for (let index = 0; index < attempts; index += 1) {
    if (service.getActiveTargetIds().length === 0) return;
    await Promise.resolve();
  }
  throw new Error("research service did not clear in-flight IDs");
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

function uploadRequest(
  app: AppHandler,
  path: string,
  form: FormData,
  headers?: Record<string, string>,
): Promise<Response> {
  return app(
    new Request(`http://mind.local${path}`, {
      method: "POST",
      ...(headers !== undefined ? { headers } : {}),
      body: form,
    }),
  );
}

const bearer = { authorization: "Bearer test-secret" };
const spoofedCfAccess = { "cf-access-authenticated-user-email": "user@example.com" };

function sessionCookie(response: Response): string {
  const header = response.headers.get("set-cookie");
  const match = header ? /mind_session=([^;]+)/.exec(header) : null;
  if (!match || !match[1]) throw new Error("Response did not set mind_session");
  return `mind_session=${match[1]}`;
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

describe("HTTP API basics and auth", () => {
  let h: Harness;

  beforeEach(() => {
    h = harness({ captureToken: "test-secret" });
  });

  afterEach(() => {
    h.store.close();
  });

  test("healthz and empty graph are public", async () => {
    const health = await request(h.app, "GET", "/healthz");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    // The handler is also exposed under `.fetch` for direct bun:test use without a port.
    const viaFetch = await h.app.fetch(new Request("http://mind.local/healthz"));
    expect(viaFetch.status).toBe(200);

    const graph = await request(h.app, "GET", "/api/graph");
    expect(graph.status).toBe(200);
    const graphBody = GraphSchema.parse(await graph.json());
    expect(graphBody.nodes).toEqual([]);
    expect(graphBody.clusters).toEqual([]);
    expect(graphBody.edges).toEqual([]);
    expect(graphBody.proposals).toEqual([]);
    expect(graphBody.captures).toEqual([]);
    expect(graphBody.snapshots).toEqual([]);
    expect(graphBody.suggestions).toEqual([]);
  });

  test("capture requires the bearer token when configured and ignores spoofed proxy headers", async () => {
    const body = { text: "unauthorized thought", source: "web" };

    const anonymous = await request(h.app, "POST", "/api/capture", { body });
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toEqual({ error: "Unauthorized" });

    const wrongToken = await request(h.app, "POST", "/api/capture", {
      body,
      headers: { authorization: "Bearer nope" },
    });
    expect(wrongToken.status).toBe(401);

    const spoofed = await request(h.app, "POST", "/api/capture", {
      body: { text: "via cloudflare access", source: "phone" },
      headers: spoofedCfAccess,
    });
    expect(spoofed.status).toBe(401);
    expect(await spoofed.json()).toEqual({ error: "Unauthorized" });

    const authorized = await request(h.app, "POST", "/api/capture", { body, headers: bearer });
    expect(authorized.status).toBe(201);
    const authorizedBody = CaptureEnvelope.parse(await authorized.json());
    expect(authorizedBody.fallback).toBe(true);
    expect(authorizedBody.capture.raw_text).toBe("unauthorized thought");
    expect(authorizedBody.nodes).toHaveLength(1);
    expect(authorizedBody.graph.nodes).toHaveLength(1);
  });

  test("DEV_NO_AUTH bypasses capture auth", async () => {
    const previous = process.env.DEV_NO_AUTH;
    process.env.DEV_NO_AUTH = "1";
    try {
      const response = await request(h.app, "POST", "/api/capture", { body: { text: "dev bypass", source: "web" } });
      expect(response.status).toBe(201);
    } finally {
      if (previous === undefined) delete process.env.DEV_NO_AUTH;
      else process.env.DEV_NO_AUTH = previous;
    }
  });

  test("capture validation errors are 400s", async () => {
    const noText = await request(h.app, "POST", "/api/capture", { body: { source: "web" }, headers: bearer });
    expect(noText.status).toBe(400);

    const badSource = await request(h.app, "POST", "/api/capture", {
      body: { text: "hello", source: "email" },
      headers: bearer,
    });
    expect(badSource.status).toBe(400);

    const malformed = await h.app(
      new Request("http://mind.local/api/capture", {
        method: "POST",
        headers: { ...bearer, "Content-Type": "application/json" },
        body: "{not json",
      }),
    );
    expect(malformed.status).toBe(400);
  });

  test("capture is open when no token is configured", async () => {
    h.store.close();
    h = harness();
    const response = await request(h.app, "POST", "/api/capture", { body: { text: "open capture", source: "web" } });
    expect(response.status).toBe(201);
  });
});

describe("Password authentication", () => {
  const PASSWORD = "correct horse battery staple";

  function authHarness(): Harness {
    return harness({ authPassword: PASSWORD, captureToken: "test-secret" });
  }

  test("auth status reports auth_required and unauthenticated before login", async () => {
    const h = authHarness();
    try {
      const status = await request(h.app, "GET", "/api/auth/status");
      expect(status.status).toBe(200);
      expect(await status.json()).toEqual({ auth_required: true, authenticated: false });
    } finally {
      h.store.close();
    }
  });

  test("unauthenticated API routes return 401 even with a spoofed Cloudflare header", async () => {
    const h = authHarness();
    try {
      const routes: { method: string; path: string; body?: unknown }[] = [
        { method: "GET", path: "/api/graph" },
        { method: "POST", path: "/api/capture", body: { text: "thought", source: "web" } },
        { method: "POST", path: "/api/sources", body: { url: "https://example.com" } },
        { method: "GET", path: "/api/export.json" },
        { method: "GET", path: "/api/tasks" },
        { method: "POST", path: "/api/tasks", body: { title: "unauthorized task" } },
        { method: "PATCH", path: "/api/tasks/task_x", body: { status: "done" } },
        { method: "DELETE", path: "/api/tasks/task_x" },
        { method: "GET", path: "/api/insights" },
        { method: "POST", path: "/api/insights", body: { narrative: "unauthorized", node_ids: ["node_a", "node_b"] } },
        { method: "POST", path: "/api/insights/discover" },
        { method: "POST", path: "/api/insights/draft", body: { node_ids: ["node_a", "node_b"] } },
        { method: "POST", path: "/api/insights/ins_x/promote", body: {} },
        { method: "PATCH", path: "/api/insights/ins_x", body: { title: "x" } },
        { method: "DELETE", path: "/api/insights/ins_x" },
        { method: "GET", path: "/api/suggestions" },
        { method: "POST", path: "/api/suggestions/generate" },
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
        const anonymous = await request(
          h.app,
          route.method,
          route.path,
          route.body !== undefined ? { body: route.body } : undefined,
        );
        expect(anonymous.status).toBe(401);
        expect(await anonymous.json()).toEqual({ error: "Unauthorized" });

        const spoofed = await request(h.app, route.method, route.path, {
          ...(route.body !== undefined ? { body: route.body } : {}),
          headers: spoofedCfAccess,
        });
        expect(spoofed.status).toBe(401);
        expect(await spoofed.json()).toEqual({ error: "Unauthorized" });
      }
    } finally {
      h.store.close();
    }
  });

  test("login validates the password and sets an HttpOnly session cookie", async () => {
    const h = authHarness();
    try {
      const wrong = await request(h.app, "POST", "/api/auth/login", { body: { password: "wrong-password" } });
      expect(wrong.status).toBe(401);

      const ok = await request(h.app, "POST", "/api/auth/login", { body: { password: PASSWORD } });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true });
      const setCookie = ok.headers.get("set-cookie") ?? "";
      expect(setCookie).toMatch(/^mind_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);

      const cookie = sessionCookie(ok);
      const status = await request(h.app, "GET", "/api/auth/status", { headers: { cookie } });
      expect(status.status).toBe(200);
      expect(await status.json()).toEqual({ auth_required: true, authenticated: true });

      const graph = await request(h.app, "GET", "/api/graph", { headers: { cookie } });
      expect(graph.status).toBe(200);

      const created = await request(h.app, "POST", "/api/nodes", {
        body: { title: "Authenticated node", body: "Created with a cookie session" },
        headers: { cookie },
      });
      expect(created.status).toBe(201);

      const secureLogin = await request(h.app, "POST", "/api/auth/login", {
        body: { password: PASSWORD },
        headers: { "x-forwarded-proto": "https" },
      });
      expect(secureLogin.status).toBe(200);
      expect(secureLogin.headers.get("set-cookie")).toContain("; Secure");
    } finally {
      h.store.close();
    }
  });

  test("tampered session cookie signature returns 401", async () => {
    const h = authHarness();
    try {
      const ok = await request(h.app, "POST", "/api/auth/login", { body: { password: PASSWORD } });
      const cookie = sessionCookie(ok);
      const token = cookie.slice("mind_session=".length);
      const tamperedToken = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
      const response = await request(h.app, "GET", "/api/graph", {
        headers: { cookie: `mind_session=${tamperedToken}` },
      });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Unauthorized" });
    } finally {
      h.store.close();
    }
  });

  test("logout clears the session cookie", async () => {
    const h = authHarness();
    try {
      const ok = await request(h.app, "POST", "/api/auth/login", { body: { password: PASSWORD } });
      const cookie = sessionCookie(ok);
      const logout = await request(h.app, "POST", "/api/auth/logout", { headers: { cookie } });
      expect(logout.status).toBe(200);
      expect(await logout.json()).toEqual({ ok: true });
      const setCookie = logout.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain("mind_session=;");
      expect(setCookie).toContain("Max-Age=0");
    } finally {
      h.store.close();
    }
  });

  test("capture bearer token still authenticates capture when password auth is enabled", async () => {
    const h = authHarness();
    try {
      const response = await request(h.app, "POST", "/api/capture", {
        body: { text: "captured with bearer", source: "phone" },
        headers: bearer,
      });
      expect(response.status).toBe(201);
      const body = CaptureEnvelope.parse(await response.json());
      expect(body.capture.raw_text).toBe("captured with bearer");
    } finally {
      h.store.close();
    }
  });

  test("rate limiter blocks an IP after 10 failed logins with 429 and Retry-After", async () => {
    const h = authHarness();
    try {
      const headers = { "cf-connecting-ip": "203.0.113.7" };
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const response = await request(h.app, "POST", "/api/auth/login", {
          body: { password: "wrong-password" },
          headers,
        });
        expect(response.status).toBe(401);
      }

      const blocked = await request(h.app, "POST", "/api/auth/login", {
        body: { password: PASSWORD },
        headers,
      });
      expect(blocked.status).toBe(429);
      const retryAfter = Number(blocked.headers.get("retry-after"));
      expect(Number.isFinite(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThan(0);
    } finally {
      h.store.close();
    }
  });

  test("successful login resets the failure counter for that IP", async () => {
    const h = authHarness();
    try {
      const headers = { "x-forwarded-for": "198.51.100.4, 10.0.0.1" };
      for (let attempt = 0; attempt < 9; attempt += 1) {
        const response = await request(h.app, "POST", "/api/auth/login", {
          body: { password: "wrong-password" },
          headers,
        });
        expect(response.status).toBe(401);
      }

      const ok = await request(h.app, "POST", "/api/auth/login", {
        body: { password: PASSWORD },
        headers,
      });
      expect(ok.status).toBe(200);

      for (let attempt = 0; attempt < 10; attempt += 1) {
        const response = await request(h.app, "POST", "/api/auth/login", {
          body: { password: "wrong-password" },
          headers,
        });
        expect(response.status).toBe(401);
      }

      const blocked = await request(h.app, "POST", "/api/auth/login", {
        body: { password: PASSWORD },
        headers,
      });
      expect(blocked.status).toBe(429);
    } finally {
      h.store.close();
    }
  });

  test("auth status and login stay open when password auth is not configured", async () => {
    const h = harness({ captureToken: "test-secret" });
    try {
      const status = await request(h.app, "GET", "/api/auth/status");
      expect(status.status).toBe(200);
      expect(await status.json()).toEqual({ auth_required: false, authenticated: true });

      const loginResponse = await request(h.app, "POST", "/api/auth/login", { body: { password: "anything" } });
      expect(loginResponse.status).toBe(200);
      expect(await loginResponse.json()).toEqual({ ok: true });
    } finally {
      h.store.close();
    }
  });
});

describe("HTTP API graph mutations", () => {
  let h: Harness;

  beforeEach(() => {
    h = harness({ captureToken: "test-secret" });
  });

  afterEach(() => {
    h.store.close();
  });

  test("manual node create, drag-only patch, substantive patch, and archive", async () => {
    const created = await request(h.app, "POST", "/api/nodes", {
      body: { title: "Manual idea", body: "manual body" },
      headers: bearer,
    });
    expect(created.status).toBe(201);
    const node = NodeEnvelope.parse(await created.json()).node;
    expect(node.title).toBe("Manual idea");
    expect(node.pinned).toBe(false);
    expect(h.store.listSnapshots()).toHaveLength(1);

    const dragged = await request(h.app, "PATCH", `/api/nodes/${node.id}`, {
      body: { x: 900, y: 800, pinned: true },
      headers: bearer,
    });
    expect(dragged.status).toBe(200);
    const draggedNode = NodeEnvelope.parse(await dragged.json()).node;
    expect(draggedNode.x).toBe(900);
    expect(draggedNode.y).toBe(800);
    expect(draggedNode.pinned).toBe(true);
    expect(h.store.listSnapshots()).toHaveLength(1);

    const edited = await request(h.app, "PATCH", `/api/nodes/${node.id}`, {
      body: { title: "Manual idea edited" },
      headers: bearer,
    });
    expect(edited.status).toBe(200);
    expect(NodeEnvelope.parse(await edited.json()).node.title).toBe("Manual idea edited");
    expect(h.store.listSnapshots()).toHaveLength(2);

    const forced = await request(h.app, "PATCH", `/api/nodes/${node.id}`, {
      body: { x: 5, y: 6, snapshot: true },
      headers: bearer,
    });
    expect(forced.status).toBe(200);
    expect(h.store.listSnapshots()).toHaveLength(3);

    const missing = await request(h.app, "PATCH", "/api/nodes/node_missing", {
      body: { title: "ghost" },
      headers: bearer,
    });
    expect(missing.status).toBe(404);

    const badStatus = await request(h.app, "PATCH", `/api/nodes/${node.id}`, {
      body: { status: "deleted" },
      headers: bearer,
    });
    expect(badStatus.status).toBe(400);

    const archived = await request(h.app, "DELETE", `/api/nodes/${node.id}`, { headers: bearer });
    expect(archived.status).toBe(200);
    expect(NodeEnvelope.parse(await archived.json()).node.status).toBe("archived");
    expect(h.store.getGraph().nodes).toEqual([]);
    expect(h.store.getGraph(true).nodes).toHaveLength(1);

    const archivedAgain = await request(h.app, "DELETE", "/api/nodes/node_missing", { headers: bearer });
    expect(archivedAgain.status).toBe(404);
  });

  test("node create and patch persist normalized themes", async () => {
    const created = await request(h.app, "POST", "/api/nodes", {
      body: { title: "Themed note", body: "body", themes: [" Focus ", "focus", ""] },
      headers: bearer,
    });
    expect(created.status).toBe(201);
    const node = NodeEnvelope.parse(await created.json()).node;
    expect(node.themes).toEqual(["Focus"]);
    expect(h.store.listSnapshots()).toHaveLength(1);

    const patched = await request(h.app, "PATCH", `/api/nodes/${node.id}`, {
      body: { themes: ["Design", "Craft"] },
      headers: bearer,
    });
    expect(patched.status).toBe(200);
    expect(NodeEnvelope.parse(await patched.json()).node.themes).toEqual(["Design", "Craft"]);
    expect(h.store.listSnapshots()).toHaveLength(2);

    const badCreate = await request(h.app, "POST", "/api/nodes", {
      body: { title: "Bad themes", body: "body", themes: "Focus" },
      headers: bearer,
    });
    expect(badCreate.status).toBe(400);

    const badPatch = await request(h.app, "PATCH", `/api/nodes/${node.id}`, {
      body: { themes: [42] },
      headers: bearer,
    });
    expect(badPatch.status).toBe(400);
  });

  test("approving create_cluster auto-pulls unpinned members before its snapshot", async () => {
    const store = h.store;
    const a = store.createNode({ title: "a", body: "a", x: 0, y: 0 });
    const b = store.createNode({ title: "b", body: "b", x: 0, y: 0 });
    const pin = store.createNode({ title: "pin", body: "pin", x: 400, y: 400, pinned: true });
    const before = {
      a: [a.x, a.y] as [number, number],
      b: [b.x, b.y] as [number, number],
      pin: [pin.x, pin.y] as [number, number],
    };
    const proposal = store.createProposal({
      op: "create_cluster",
      reason: "group the pair",
      payload: { title: "Pair", node_ids: [a.id, b.id] },
    });

    const approved = await request(h.app, "POST", `/api/proposals/${proposal.id}/approve`, { headers: bearer });
    expect(approved.status).toBe(200);
    const body = ApproveEnvelope.parse(await approved.json());
    expect(body.proposal.status).toBe("approved");
    const cluster = body.graph.clusters[0]!;
    const graphA = body.graph.nodes.find((node) => node.id === a.id)!;
    const graphB = body.graph.nodes.find((node) => node.id === b.id)!;
    const graphPin = body.graph.nodes.find((node) => node.id === pin.id)!;
    expect(graphA.cluster_id).toBe(cluster.id);
    expect(graphB.cluster_id).toBe(cluster.id);
    expect([graphA.x, graphA.y]).not.toEqual(before.a);
    expect([graphB.x, graphB.y]).not.toEqual(before.b);
    expect([graphPin.x, graphPin.y]).toEqual(before.pin);

    // The approval's single snapshot captured the auto-pulled layout.
    const persisted = store.getGraph();
    expect(persisted.nodes.find((node) => node.id === a.id)?.x).toBe(graphA.x);
    expect(store.listSnapshots()).toHaveLength(1);
    expect(store.listSnapshots()[0]?.actor).toBe("llm_approved");
  });

  test("batch node positions update coordinates with a single snapshot", async () => {
    const store = h.store;
    const a = store.createNode({ title: "a", body: "a", x: 0, y: 0 });
    const b = store.createNode({ title: "b", body: "b", x: 10, y: 10 });
    const snapshotsBefore = store.listSnapshots().length;

    const response = await request(h.app, "POST", "/api/nodes/positions", {
      body: [
        { id: a.id, x: 100, y: 200 },
        { id: b.id, x: 300, y: 400, pinned: true },
      ],
      headers: bearer,
    });
    expect(response.status).toBe(200);
    const positionsBody = PositionsEnvelope.parse(await response.json());
    expect(positionsBody.updated).toBe(2);
    const graph = store.getGraph();
    expect([graph.nodes.find((node) => node.id === a.id)?.x, graph.nodes.find((node) => node.id === a.id)?.y]).toEqual([
      100, 200,
    ]);
    expect(graph.nodes.find((node) => node.id === b.id)?.pinned).toBe(true);
    expect(store.listSnapshots()).toHaveLength(snapshotsBefore + 1);
    expect(store.listSnapshots()[0]?.summary).toBe("Updated layout");

    const wrapped = await request(h.app, "POST", "/api/nodes/positions", {
      body: { positions: [{ id: a.id, x: 7, y: 8 }] },
      headers: bearer,
    });
    expect(wrapped.status).toBe(200);
    expect(store.getGraph().nodes.find((node) => node.id === a.id)?.x).toBe(7);

    const bad = await request(h.app, "POST", "/api/nodes/positions", {
      body: [{ id: "node_missing", x: 0, y: 0 }],
      headers: bearer,
    });
    expect(bad.status).toBe(404);

    const notArray = await request(h.app, "POST", "/api/nodes/positions", {
      body: { nope: true },
      headers: bearer,
    });
    expect(notArray.status).toBe(400);
  });

  test("batch positions roll back every earlier entry when one node is missing", async () => {
    const store = h.store;
    const valid = store.createNode({ title: "valid", body: "valid", x: 10, y: 20 });
    const snapshotsBefore = store.listSnapshots().length;

    const response = await request(h.app, "POST", "/api/nodes/positions", {
      body: [
        { id: valid.id, x: 500, y: 600, pinned: true },
        { id: "node_missing", x: 1, y: 1 },
      ],
      headers: bearer,
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Node not found: node_missing" });

    const graph = store.getGraph();
    const unchanged = graph.nodes.find((node) => node.id === valid.id);
    expect([unchanged?.x, unchanged?.y, unchanged?.pinned]).toEqual([10, 20, false]);
    expect(store.listSnapshots()).toHaveLength(snapshotsBefore);
  });

  test("manual edges create, deduplicate, reject self-loops, and delete", async () => {
    const store = h.store;
    const a = store.createNode({ title: "a", body: "a", x: 0, y: 0 });
    const b = store.createNode({ title: "b", body: "b", x: 0, y: 0 });

    const created = await request(h.app, "POST", "/api/edges", {
      body: { from_node_id: a.id, to_node_id: b.id, relation: "supports", reason: "a supports b" },
      headers: bearer,
    });
    expect(created.status).toBe(201);
    const edge = EdgeEnvelope.parse(await created.json()).edge;
    expect(edge.relation).toBe("supports");
    expect(h.store.listSnapshots()).toHaveLength(1);

    const duplicate = await request(h.app, "POST", "/api/edges", {
      body: { from_node_id: a.id, to_node_id: b.id, relation: "supports" },
      headers: bearer,
    });
    expect(duplicate.status).toBe(201);
    expect(EdgeEnvelope.parse(await duplicate.json()).edge.id).toBe(edge.id);
    expect(store.getGraph().edges).toHaveLength(1);

    const selfLoop = await request(h.app, "POST", "/api/edges", {
      body: { from_node_id: a.id, to_node_id: a.id, relation: "manual" },
      headers: bearer,
    });
    expect(selfLoop.status).toBe(400);

    const badRelation = await request(h.app, "POST", "/api/edges", {
      body: { from_node_id: a.id, to_node_id: b.id, relation: "bogus" },
      headers: bearer,
    });
    expect(badRelation.status).toBe(400);

    const removed = await request(h.app, "DELETE", `/api/edges/${edge.id}`, { headers: bearer });
    expect(removed.status).toBe(200);
    expect(store.getGraph().edges).toEqual([]);

    const removedAgain = await request(h.app, "DELETE", `/api/edges/${edge.id}`, { headers: bearer });
    expect(removedAgain.status).toBe(404);
  });

  test("edge strength validates on POST, updates via PATCH, and rejects invalid values", async () => {
    const store = h.store;
    const a = store.createNode({ title: "a", body: "a", x: 0, y: 0 });
    const b = store.createNode({ title: "b", body: "b", x: 0, y: 0 });

    const invalidPostZero = await request(h.app, "POST", "/api/edges", {
      body: { from_node_id: a.id, to_node_id: b.id, relation: "supports", strength: 0 },
      headers: bearer,
    });
    expect(invalidPostZero.status).toBe(400);
    const invalidPostFour = await request(h.app, "POST", "/api/edges", {
      body: { from_node_id: a.id, to_node_id: b.id, relation: "supports", strength: 4 },
      headers: bearer,
    });
    expect(invalidPostFour.status).toBe(400);
    expect(store.getGraph().edges).toEqual([]);

    const created = await request(h.app, "POST", "/api/edges", {
      body: { from_node_id: a.id, to_node_id: b.id, relation: "supports", reason: "strong", strength: 3 },
      headers: bearer,
    });
    expect(created.status).toBe(201);
    const edge = EdgeEnvelope.parse(await created.json()).edge;
    expect(edge.strength).toBe(3);
    expect(store.listSnapshots()).toHaveLength(1);

    const patched = await request(h.app, "PATCH", `/api/edges/${edge.id}`, {
      body: { strength: 1 },
      headers: bearer,
    });
    expect(patched.status).toBe(200);
    const patchedEdge = EdgeEnvelope.parse(await patched.json()).edge;
    expect(patchedEdge.id).toBe(edge.id);
    expect(patchedEdge.strength).toBe(1);
    expect(store.getGraph().edges.find((item) => item.id === edge.id)?.strength).toBe(1);
    expect(store.listSnapshots()).toHaveLength(2);

    const patchedDetails = await request(h.app, "PATCH", `/api/edges/${edge.id}`, {
      body: { relation: "combines_with", reason: "updated reason" },
      headers: bearer,
    });
    expect(patchedDetails.status).toBe(200);
    const detailedEdge = EdgeEnvelope.parse(await patchedDetails.json()).edge;
    expect(detailedEdge.relation).toBe("combines_with");
    expect(detailedEdge.reason).toBe("updated reason");
    expect(detailedEdge.strength).toBe(1);

    const invalidPatchZero = await request(h.app, "PATCH", `/api/edges/${edge.id}`, {
      body: { strength: 0 },
      headers: bearer,
    });
    expect(invalidPatchZero.status).toBe(400);
    const invalidPatchFour = await request(h.app, "PATCH", `/api/edges/${edge.id}`, {
      body: { strength: 4 },
      headers: bearer,
    });
    expect(invalidPatchFour.status).toBe(400);
    const invalidPatchRelation = await request(h.app, "PATCH", `/api/edges/${edge.id}`, {
      body: { relation: "bogus" },
      headers: bearer,
    });
    expect(invalidPatchRelation.status).toBe(400);
    const invalidReason = await request(h.app, "PATCH", `/api/edges/${edge.id}`, {
      body: { reason: 123 },
      headers: bearer,
    });
    expect(invalidReason.status).toBe(400);
    const emptyPatch = await request(h.app, "PATCH", `/api/edges/${edge.id}`, {
      body: {},
      headers: bearer,
    });
    expect(emptyPatch.status).toBe(400);
    expect(store.getGraph().edges.find((item) => item.id === edge.id)?.strength).toBe(1);
    expect(store.listSnapshots()).toHaveLength(3);

    const missing = await request(h.app, "PATCH", "/api/edges/edge_missing", {
      body: { strength: 2 },
      headers: bearer,
    });
    expect(missing.status).toBe(404);
    expect(store.listSnapshots()).toHaveLength(3);
  });

  test("manual clusters create, patch, and archive members", async () => {
    const store = h.store;
    const a = store.createNode({ title: "a", body: "a", x: 0, y: 0 });
    const b = store.createNode({ title: "b", body: "b", x: 0, y: 0 });

    const created = await request(h.app, "POST", "/api/clusters", {
      body: { title: "Theme", node_ids: [a.id] },
      headers: bearer,
    });
    expect(created.status).toBe(201);
    const cluster = ClusterEnvelope.parse(await created.json()).cluster;
    expect(cluster.title).toBe("Theme");
    expect(store.getGraph().nodes.find((node) => node.id === a.id)?.cluster_id).toBe(cluster.id);
    expect(store.listSnapshots()).toHaveLength(1);

    const patched = await request(h.app, "PATCH", `/api/clusters/${cluster.id}`, {
      body: { title: "Renamed", summary: "real summary" },
      headers: bearer,
    });
    expect(patched.status).toBe(200);
    const patchedCluster = ClusterEnvelope.parse(await patched.json()).cluster;
    expect(patchedCluster.title).toBe("Renamed");
    expect(patchedCluster.summary).toBe("real summary");
    expect(store.getGraph().nodes.find((node) => node.id === b.id)?.cluster_id).toBeNull();

    const missing = await request(h.app, "PATCH", "/api/clusters/clu_missing", {
      body: { title: "x" },
      headers: bearer,
    });
    expect(missing.status).toBe(404);

    const archived = await request(h.app, "DELETE", `/api/clusters/${cluster.id}`, { headers: bearer });
    expect(archived.status).toBe(200);
    expect(ClusterEnvelope.parse(await archived.json()).cluster.status).toBe("archived");
    const graph = store.getGraph();
    expect(graph.clusters).toEqual([]);
    expect(graph.nodes.every((node) => node.cluster_id === null)).toBe(true);

    const archiveMissing = await request(h.app, "DELETE", "/api/clusters/clu_missing", { headers: bearer });
    expect(archiveMissing.status).toBe(404);
  });
});

describe("HTTP API proposals, tweak, snapshots, export", () => {
  let h: Harness;

  beforeEach(() => {
    h = harness({ captureToken: "test-secret" });
  });

  afterEach(() => {
    h.store.close();
  });

  test("proposal approve applies the op, honors title override, and reports conflicts", async () => {
    const store = h.store;
    const a = store.createNode({ title: "a", body: "a", x: 0, y: 0 });
    const proposal = store.createProposal({
      op: "create_cluster",
      reason: "emergent",
      payload: { title: "Auto theme", node_ids: [a.id] },
    });

    const approved = await request(h.app, "POST", `/api/proposals/${proposal.id}/approve`, {
      body: { title: "Chosen theme" },
      headers: bearer,
    });
    expect(approved.status).toBe(200);
    const approvedBody = ApproveEnvelope.parse(await approved.json());
    expect(approvedBody.proposal.status).toBe("approved");
    expect(approvedBody.snapshot.actor).toBe("llm_approved");
    expect(approvedBody.graph.clusters[0]?.title).toBe("Chosen theme");
    expect(approvedBody.graph.nodes[0]?.cluster_id).toBe(approvedBody.graph.clusters[0]?.id);

    const again = await request(h.app, "POST", `/api/proposals/${proposal.id}/approve`, { headers: bearer });
    expect(again.status).toBe(409);

    const missing = await request(h.app, "POST", "/api/proposals/prop_missing/approve", { headers: bearer });
    expect(missing.status).toBe(404);
  });

  test("proposal reject marks it rejected and hides pending proposals", async () => {
    const store = h.store;
    const proposal = store.createProposal({ op: "create_cluster", reason: "no", payload: { title: "X" } });
    const rejected = await request(h.app, "POST", `/api/proposals/${proposal.id}/reject`, { headers: bearer });
    expect(rejected.status).toBe(200);
    expect(ProposalEnvelope.parse(await rejected.json()).proposal.status).toBe("rejected");
    expect(store.getGraph().proposals).toEqual([]);

    const missing = await request(h.app, "POST", "/api/proposals/prop_missing/reject", { headers: bearer });
    expect(missing.status).toBe(404);
  });

  test("tweak endpoint applies actions through the service", async () => {
    const store = h.store;
    const a = store.createNode({ title: "A", body: "a", x: 0, y: 0 });
    const analysis = {
      summary: "Renamed the node.",
      direct_actions: [{ action: "update_node", node_id: a.id, title: "Renamed" }],
      proposals: [],
    };
    const llm = scriptedLlm([JSON.stringify(analysis)]);
    const service = CaptureService(store, llm);
    const app = createApp({ store, captureService: service, captureToken: "test-secret" });

    const response = await request(app, "POST", "/api/tweak", {
      body: { instruction: "rename A" },
      headers: bearer,
    });
    expect(response.status).toBe(200);
    const body = TweakEnvelope.parse(await response.json());
    expect(body.applied_count).toBe(1);
    expect(body.summary).toBe("Renamed the node.");
    expect(body.graph.nodes[0]?.title).toBe("Renamed");

    const empty = await request(app, "POST", "/api/tweak", { body: { instruction: " " }, headers: bearer });
    expect(empty.status).toBe(400);

    const offlineStore = new MindStore(":memory:");
    try {
      const offlineApp = createApp({
        store: offlineStore,
        captureService: CaptureService(offlineStore, offlineLlm()),
        captureToken: "test-secret",
      });
      const failed = await request(offlineApp, "POST", "/api/tweak", {
        body: { instruction: "rename something" },
        headers: bearer,
      });
      expect(failed.status).toBe(502);
    } finally {
      offlineStore.close();
    }
  });

  test("organize endpoint groups unclustered nodes and reports its counts", async () => {
    const store = new MindStore(":memory:");
    try {
      const a = store.createNode({ title: "Camera setup", body: "a", x: 0, y: 0 });
      const b = store.createNode({ title: "Lens notes", body: "b", x: 40, y: 0 });
      const analysis = {
        summary: "Capture gear forms one theme",
        clusters_to_create: [{ title: "Capture gear", summary: "Cameras and lenses", node_ids: [a.id, b.id] }],
        cluster_assignments: [],
        node_themes: [
          { node_id: a.id, themes: ["Capture", "Gear"] },
          { node_id: b.id, themes: ["Capture"] },
        ],
        proposals: [],
      };
      const app = createApp({
        store,
        captureService: CaptureService(store, scriptedLlm([JSON.stringify(analysis)])),
        captureToken: "test-secret",
      });

      const response = await request(app, "POST", "/api/organize", { headers: bearer });
      expect(response.status).toBe(200);
      const body = OrganizeEnvelope.parse(await response.json());
      expect(body.created_clusters).toBe(1);
      expect(body.assigned_count).toBe(2);
      expect(body.tagged_count).toBe(2);
      expect(body.summary).toContain("Capture gear");
      expect(body.graph.clusters[0]?.title).toBe("Capture gear");
      expect(body.graph.nodes.find((node) => node.id === a.id)?.themes).toEqual(["Capture", "Gear"]);
      expect(store.listSnapshots()).toHaveLength(2);
      expect(store.listSnapshots()[1]?.summary).toBe("Before Find Themes");
    } finally {
      store.close();
    }
  });

  test("organize endpoint surfaces LLM failure as 502 without a snapshot", async () => {
    const response = await request(h.app, "POST", "/api/organize", { headers: bearer });
    expect(response.status).toBe(502);
    expect(h.store.listSnapshots()).toEqual([]);
  });

  test("snapshot list and transactional restore rollback through HTTP", async () => {
    const store = h.store;
    const first = store.createNode({ title: "first", body: "first", x: 0, y: 0 });
    const snapshot = store.writeSnapshot("user", "one node");

    store.createNode({ title: "second", body: "second", x: 100, y: 0 });
    store.updateNode(first.id, { title: "first changed" });

    const listed = await request(h.app, "GET", "/api/snapshots", { headers: bearer });
    expect(listed.status).toBe(200);
    const listedBody = SnapshotSchema.array().parse(await listed.json());
    expect(listedBody.some((item) => item.id === snapshot.id)).toBe(true);
    expect(store.getGraph().nodes).toHaveLength(2);

    const restored = await request(h.app, "POST", `/api/snapshots/${snapshot.id}/restore`, { headers: bearer });
    expect(restored.status).toBe(200);
    const restoredBody = RestoreEnvelope.parse(await restored.json());
    expect(restoredBody.snapshot.actor).toBe("user");
    expect(restoredBody.snapshot.summary).toBe(`Restored snapshot ${snapshot.id}`);
    expect(restoredBody.graph.nodes.map((node) => node.title)).toEqual(["first"]);

    const missing = await request(h.app, "POST", "/api/snapshots/snap_missing/restore", { headers: bearer });
    expect(missing.status).toBe(404);
  });

  test("export.json exposes the canonical dump", async () => {
    h.store.createNode({ title: "export me", body: "body", x: 1, y: 2 });
    const response = await request(h.app, "GET", "/api/export.json", { headers: bearer });
    expect(response.status).toBe(200);
    const body = ExportEnvelope.parse(await response.json());
    expect(body.nodes[0]?.title).toBe("export me");
    expect(body.tasks).toEqual([]);
    expect(body.insights).toEqual([]);
    expect(body.suggestions).toEqual([]);
  });

  test("POST /api/sources creates a source card, links it via LLM, attaches it, and reuses duplicates", async () => {
    let llmCalls = 0;
    let anchorNodeId = "";
    let fetchCalls = 0;
    const storeHarness = harness({
      captureToken: "test-secret",
      llm: {
        async chatJson() {
          llmCalls += 1;
          return JSON.stringify({
            nodes_to_add: [
              {
                temp_id: "t1",
                title: "LLM Source Title",
                body: "LLM source summary",
                themes: ["Research"],
                near_node_id: anchorNodeId,
              },
            ],
            edges_to_add: [
              {
                from_ref: "t1",
                to_node_id: anchorNodeId,
                relation: "supports",
                reason: "The source supports the anchor idea",
              },
            ],
            clusters_to_create: [],
            theme_updates: [],
            proposals: [],
          });
        },
      },
    });

    try {
      await withMockFetch(
        async () => {
          fetchCalls += 1;
          return new Response(SOURCE_HTML, { status: 200, headers: { "content-type": "text/html" } });
        },
        async () => {
          anchorNodeId = storeHarness.store.createNode({
            title: "Anchor",
            body: "anchor body",
            x: 0,
            y: 0,
          }).id;

          const created = await request(storeHarness.app, "POST", "/api/sources", {
            body: {
              url: "https://93.184.216.34/article",
              note: "important note",
              attach_to_node_id: anchorNodeId,
            },
            headers: bearer,
          });
          expect(created.status).toBe(201);
          const body = SourceEnvelope.parse(await created.json());
          expect(body.reused).toBe(false);
          expect(body.fallback).toBe(false);
          expect(body.capture?.raw_text).toBe("https://93.184.216.34/article\nimportant note");
          expect(body.node.kind).toBe("source");
          expect(body.node.title).toBe("LLM Source Title");
          expect(body.node.body).toBe("LLM source summary");
          expect(body.node.themes).toEqual(["Research"]);
          expect(body.node.source?.domain).toBe("93.184.216.34");
          expect(body.node.source?.extracted_text).toContain("Focused work builds durable understanding");
          expect(body.node.source?.image_url).toBe("https://93.184.216.34/cover.png");
          expect(body.node.source?.fetch_error).toBeNull();
          expect(body.edges.some((edge) => edge.from_node_id === anchorNodeId && edge.to_node_id === body.node.id && edge.relation === "part_of" && edge.reason === "Attached source")).toBe(true);
          expect(body.edges.some((edge) => edge.to_node_id === anchorNodeId && edge.relation === "supports")).toBe(true);
          expect(body.graph.nodes).toHaveLength(2);
          expect(llmCalls).toBe(1);
          expect(fetchCalls).toBe(1);
          expect(storeHarness.store.listSnapshots()[0]?.actor).toBe("llm_auto_add");

          const secondIdea = storeHarness.store.createNode({
            title: "Second idea",
            body: "second body",
            x: 400,
            y: 0,
          });
          const reused = await request(storeHarness.app, "POST", "/api/sources", {
            body: { url: "https://93.184.216.34/article", attach_to_node_id: secondIdea.id },
            headers: bearer,
          });
          expect(reused.status).toBe(201);
          const reusedBody = SourceEnvelope.parse(await reused.json());
          expect(reusedBody.reused).toBe(true);
          expect(reusedBody.fallback).toBe(false);
          expect(reusedBody.node.id).toBe(body.node.id);
          expect(reusedBody.capture).toBeUndefined();
          expect(reusedBody.graph.nodes.filter((node) => node.kind === "source")).toHaveLength(1);
          expect(reusedBody.edges.some((edge) => edge.from_node_id === secondIdea.id && edge.to_node_id === body.node.id && edge.relation === "part_of" && edge.reason === "Attached source")).toBe(true);
          expect(llmCalls).toBe(1);
          expect(fetchCalls).toBe(1);
        },
      );
    } finally {
      storeHarness.store.close();
    }
  });

  test("POST /api/sources rejects invalid URLs and SSRF private hosts with 400", async () => {
    const response = await request(h.app, "POST", "/api/sources", {
      body: { url: "http://192.168.1.10/admin" },
      headers: bearer,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Blocked non-public URL" });

    const localhost = await request(h.app, "POST", "/api/sources", {
      body: { url: "http://localhost:3000/" },
      headers: bearer,
    });
    expect(localhost.status).toBe(400);

    const badScheme = await request(h.app, "POST", "/api/sources", {
      body: { url: "file:///etc/passwd" },
      headers: bearer,
    });
    expect(badScheme.status).toBe(400);
    expect((await badScheme.json() as { error: string }).error).toContain("http or https");

    expect(h.store.listSnapshots()).toEqual([]);
    expect(h.store.getExportJson().nodes).toEqual([]);
  });

  test("POST /api/capture auto-routes a bare URL to ingestSource with a consistent response shape", async () => {
    const localHarness = harness({
      captureToken: "test-secret",
      llm: {
        async chatJson() {
          return JSON.stringify({
            nodes_to_add: [{ temp_id: "t1", title: "Captured Source", body: "Captured body", themes: ["Links"] }],
            edges_to_add: [],
            clusters_to_create: [],
            theme_updates: [],
            proposals: [],
          });
        },
      },
    });
    try {
      await withMockFetch(
        async () => new Response(SOURCE_HTML, { status: 200 }),
        async () => {
          const response = await request(localHarness.app, "POST", "/api/capture", {
            body: { text: "https://93.184.216.34/article", source: "web" },
            headers: bearer,
          });
          expect(response.status).toBe(201);
          const body = CaptureEnvelope.parse(await response.json());
          expect(body.fallback).toBe(false);
          expect(body.capture.raw_text).toBe("https://93.184.216.34/article");
          expect(body.nodes).toHaveLength(1);
          expect(body.nodes[0]?.kind).toBe("source");
          expect(body.nodes[0]?.source?.extracted_text).toContain("Focused work");
          expect(body.graph.nodes[0]?.kind).toBe("source");
          expect(body.edges).toEqual([]);
        },
      );
    } finally {
      localHarness.store.close();
    }
  });

  test("POST /api/capture returns 400 when a pasted URL is SSRF-blocked", async () => {
    const response = await request(h.app, "POST", "/api/capture", {
      body: { text: "http://127.0.0.1/admin", source: "web" },
      headers: bearer,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Blocked non-public URL" });
    expect(h.store.getExportJson().captures).toEqual([]);
    expect(h.store.getExportJson().nodes).toEqual([]);
  });

  test("unknown routes are 404 and static SPA fallback serves index.html", async () => {
    const unknown = await request(h.app, "GET", "/api/nope", { headers: bearer });
    expect(unknown.status).toBe(404);

    const base = mkdtempSync(join(tmpdir(), "mind-static-"));
    writeFileSync(join(base, "index.html"), "<!doctype html><title>mind</title>");
    const manifest = {
      name: "mind",
      short_name: "mind",
      start_url: "/",
      display: "standalone",
      background_color: "#0d1117",
      theme_color: "#0d1117",
      icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
    };
    writeFileSync(join(base, "manifest.webmanifest"), JSON.stringify(manifest));
    const staticStore = new MindStore(":memory:");
    try {
      const staticApp = createApp({
        store: staticStore,
        captureService: CaptureService(staticStore, offlineLlm()),
        staticDir: base,
      });
      const index = await request(staticApp, "GET", "/");
      expect(index.status).toBe(200);
      expect(index.headers.get("content-type")).toContain("text/html");
      expect(await index.text()).toContain("<title>mind</title>");

      const spaRoute = await request(staticApp, "GET", "/board");
      expect(spaRoute.status).toBe(200);
      expect(await spaRoute.text()).toContain("<title>mind</title>");

      const manifestResponse = await request(staticApp, "GET", "/manifest.webmanifest");
      expect(manifestResponse.status).toBe(200);
      expect(manifestResponse.headers.get("content-type")).toBe("application/manifest+json");
      expect(await manifestResponse.json()).toEqual(manifest);

      const missingAsset = await request(staticApp, "GET", "/missing.js");
      expect(missingAsset.status).toBe(404);
    } finally {
      staticStore.close();
      rmSync(base, { recursive: true, force: true });
    }

    const noStatic = await request(h.app, "GET", "/");
    expect(noStatic.status).toBe(404);
  });
});

describe("HTTP API tasks and source read status", () => {
  let h: Harness;

  beforeEach(() => {
    h = harness({ captureToken: "test-secret" });
  });

  afterEach(() => {
    h.store.close();
  });

  test("GET/POST/PATCH/DELETE /api/tasks validate payloads, snapshot, filter, and soft-delete", async () => {
    const ideaAResponse = await request(h.app, "POST", "/api/nodes", {
      body: { title: "Idea A", body: "idea a" },
      headers: bearer,
    });
    expect(ideaAResponse.status).toBe(201);
    const ideaA = NodeEnvelope.parse(await ideaAResponse.json()).node;

    const ideaBResponse = await request(h.app, "POST", "/api/nodes", {
      body: { title: "Idea B", body: "idea b" },
      headers: bearer,
    });
    expect(ideaBResponse.status).toBe(201);
    const ideaB = NodeEnvelope.parse(await ideaBResponse.json()).node;

    const createAResponse = await request(h.app, "POST", "/api/tasks", {
      body: {
        title: "  Task A  ",
        due_date: "2026-12-20",
        linked_node_ids: [ideaA.id, ideaA.id, "node_missing"],
      },
      headers: bearer,
    });
    expect(createAResponse.status).toBe(201);
    const createdA = TaskEnvelope.parse(await createAResponse.json());
    expect(createdA.task.title).toBe("Task A");
    expect(createdA.task.status).toBe("todo");
    expect(createdA.task.due_date).toBe("2026-12-20");
    expect(createdA.task.linked_node_ids).toEqual([ideaA.id]);
    expect(createdA.task.completed_at).toBeNull();
    expect(createdA.task.deleted_at).toBeNull();
    expect(createdA.graph.tasks.map((task) => task.id)).toEqual([createdA.task.id]);
    expect(h.store.listSnapshots()[0]?.summary).toBe("Created task: Task A");

    const createBResponse = await request(h.app, "POST", "/api/tasks", {
      body: { title: "Task B", linked_node_ids: [ideaB.id] },
      headers: bearer,
    });
    expect(createBResponse.status).toBe(201);
    const createdB = TaskEnvelope.parse(await createBResponse.json());

    const createCResponse = await request(h.app, "POST", "/api/tasks", {
      body: { title: "Task C", due_date: "2026-12-30", linked_node_ids: [ideaA.id] },
      headers: bearer,
    });
    expect(createCResponse.status).toBe(201);
    const createdC = TaskEnvelope.parse(await createCResponse.json());

    const patchAResponse = await request(h.app, "PATCH", `/api/tasks/${createdA.task.id}`, {
      body: { title: "Task A done", status: "done", linked_node_ids: [ideaA.id] },
      headers: bearer,
    });
    expect(patchAResponse.status).toBe(200);
    const patchedA = TaskEnvelope.parse(await patchAResponse.json());
    expect(patchedA.task.title).toBe("Task A done");
    expect(patchedA.task.status).toBe("done");
    expect(patchedA.task.completed_at).not.toBeNull();
    expect(patchedA.task.deleted_at).toBeNull();
    expect(h.store.listSnapshots()[0]?.summary).toBe("Updated task: Task A done");

    const clearDueResponse = await request(h.app, "PATCH", `/api/tasks/${createdC.task.id}`, {
      body: { due_date: null },
      headers: bearer,
    });
    expect(clearDueResponse.status).toBe(200);
    expect(TaskEnvelope.parse(await clearDueResponse.json()).task.due_date).toBeNull();

    const deleteBResponse = await request(h.app, "DELETE", `/api/tasks/${createdB.task.id}`, {
      headers: bearer,
    });
    expect(deleteBResponse.status).toBe(200);
    const deletedB = TaskEnvelope.parse(await deleteBResponse.json());
    expect(deletedB.task.status).toBe("deleted");
    expect(deletedB.task.deleted_at).not.toBeNull();
    expect(deletedB.graph.tasks.find((task) => task.id === createdB.task.id)?.status).toBe("deleted");
    expect(h.store.listSnapshots()[0]?.summary).toBe("Deleted task: Task B");

    const allResponse = await request(h.app, "GET", "/api/tasks", { headers: bearer });
    expect(allResponse.status).toBe(200);
    const allTasks = z.array(TaskSchema).parse(await allResponse.json());
    expect(allTasks.map((task) => task.id)).toEqual([
      createdC.task.id,
      createdA.task.id,
      createdB.task.id,
    ]);
    expect(allTasks.map((task) => task.status)).toEqual(["todo", "done", "deleted"]);

    const todoTasks = z.array(TaskSchema).parse(
      await (await request(h.app, "GET", "/api/tasks?status=todo", { headers: bearer })).json(),
    );
    expect(todoTasks.map((task) => task.id)).toEqual([createdC.task.id]);

    const doneTasks = z.array(TaskSchema).parse(
      await (await request(h.app, "GET", "/api/tasks?status=done", { headers: bearer })).json(),
    );
    expect(doneTasks.map((task) => task.id)).toEqual([createdA.task.id]);

    const deletedTasks = z.array(TaskSchema).parse(
      await (await request(h.app, "GET", "/api/tasks?status=deleted", { headers: bearer })).json(),
    );
    expect(deletedTasks.map((task) => task.id)).toEqual([createdB.task.id]);

    const ideaATasks = z.array(TaskSchema).parse(
      await (await request(h.app, "GET", `/api/tasks?node_id=${ideaA.id}`, { headers: bearer })).json(),
    );
    expect(ideaATasks.map((task) => task.id)).toEqual([createdC.task.id, createdA.task.id]);

    const ideaBDeletedTasks = z.array(TaskSchema).parse(
      await (
        await request(h.app, "GET", `/api/tasks?node_id=${ideaB.id}&status=deleted`, { headers: bearer })
      ).json(),
    );
    expect(ideaBDeletedTasks.map((task) => task.id)).toEqual([createdB.task.id]);

    const badStatusFilter = await request(h.app, "GET", "/api/tasks?status=archived", { headers: bearer });
    expect(badStatusFilter.status).toBe(400);

    const emptyTitle = await request(h.app, "POST", "/api/tasks", {
      body: { title: "   " },
      headers: bearer,
    });
    expect(emptyTitle.status).toBe(400);

    const nonStringTitle = await request(h.app, "POST", "/api/tasks", {
      body: { title: 42 },
      headers: bearer,
    });
    expect(nonStringTitle.status).toBe(400);

    const badDueDate = await request(h.app, "POST", "/api/tasks", {
      body: { title: "Valid", due_date: 123 },
      headers: bearer,
    });
    expect(badDueDate.status).toBe(400);

    const badLinkedIds = await request(h.app, "POST", "/api/tasks", {
      body: { title: "Valid", linked_node_ids: "node_a" },
      headers: bearer,
    });
    expect(badLinkedIds.status).toBe(400);

    const badPatchStatus = await request(h.app, "PATCH", `/api/tasks/${createdA.task.id}`, {
      body: { status: "archived" },
      headers: bearer,
    });
    expect(badPatchStatus.status).toBe(400);

    const emptyPatch = await request(h.app, "PATCH", `/api/tasks/${createdA.task.id}`, {
      body: {},
      headers: bearer,
    });
    expect(emptyPatch.status).toBe(400);

    const emptyPatchTitle = await request(h.app, "PATCH", `/api/tasks/${createdA.task.id}`, {
      body: { title: "   " },
      headers: bearer,
    });
    expect(emptyPatchTitle.status).toBe(400);

    const missingPatch = await request(h.app, "PATCH", "/api/tasks/task_missing", {
      body: { title: "Ghost" },
      headers: bearer,
    });
    expect(missingPatch.status).toBe(404);

    const missingDelete = await request(h.app, "DELETE", "/api/tasks/task_missing", { headers: bearer });
    expect(missingDelete.status).toBe(404);
  });

  test("PATCH /api/nodes/:id toggles source.read on sources and rejects ideas", async () => {
    const ideaResponse = await request(h.app, "POST", "/api/nodes", {
      body: { title: "Plain idea", body: "idea body" },
      headers: bearer,
    });
    expect(ideaResponse.status).toBe(201);
    const idea = NodeEnvelope.parse(await ideaResponse.json()).node;

    const source = h.store.createNode({
      title: "Example source",
      body: "source body",
      kind: "source",
      source: {
        url: "https://example.com/article",
        domain: "example.com",
        site_name: null,
        description: null,
        image_url: null,
        favicon_url: null,
        extracted_text: "readable text",
        fetched_at: "2026-01-01T00:00:00.000Z",
        fetch_error: null,
      },
      x: 10,
      y: 20,
    });
    expect(source.source?.read).toBeUndefined();
    const initialSnapshots = h.store.listSnapshots().length;

    const readResponse = await request(h.app, "PATCH", `/api/nodes/${source.id}`, {
      body: { source_read: true },
      headers: bearer,
    });
    expect(readResponse.status).toBe(200);
    const readBody = NodeEnvelope.parse(await readResponse.json());
    expect(readBody.node.source?.read).toBe(true);
    expect(readBody.graph.nodes.find((node) => node.id === source.id)?.source?.read).toBe(true);
    expect(h.store.listSnapshots().length).toBe(initialSnapshots + 1);

    const unreadResponse = await request(h.app, "PATCH", `/api/nodes/${source.id}`, {
      body: { source_read: false },
      headers: bearer,
    });
    expect(unreadResponse.status).toBe(200);
    const unreadBody = NodeEnvelope.parse(await unreadResponse.json());
    expect(unreadBody.node.source?.read).toBe(false);
    expect(unreadBody.graph.nodes.find((node) => node.id === source.id)?.source?.read).toBe(false);
    expect(h.store.listSnapshots().length).toBe(initialSnapshots + 2);

    const ideaRejected = await request(h.app, "PATCH", `/api/nodes/${idea.id}`, {
      body: { source_read: true },
      headers: bearer,
    });
    expect(ideaRejected.status).toBe(400);
    expect((await ideaRejected.json() as { error: string }).error).toContain("source nodes");
    expect(h.store.listSnapshots().length).toBe(initialSnapshots + 2);

    const nonBoolean = await request(h.app, "PATCH", `/api/nodes/${source.id}`, {
      body: { source_read: "yes" },
      headers: bearer,
    });
    expect(nonBoolean.status).toBe(400);

    const missingNode = await request(h.app, "PATCH", "/api/nodes/node_missing", {
      body: { source_read: true },
      headers: bearer,
    });
    expect(missingNode.status).toBe(404);
    expect(h.store.listSnapshots().length).toBe(initialSnapshots + 2);

    const combined = await request(h.app, "PATCH", `/api/nodes/${source.id}`, {
      body: { title: "Renamed source", source_read: true },
      headers: bearer,
    });
    expect(combined.status).toBe(200);
    const combinedBody = NodeEnvelope.parse(await combined.json());
    expect(combinedBody.node.title).toBe("Renamed source");
    expect(combinedBody.node.source?.read).toBe(true);
    expect(h.store.listSnapshots().length).toBe(initialSnapshots + 3);
  });
});

describe("HTTP API local media uploads and snapshot detail", () => {
  test("POST /api/media uploads PNG and markdown, attaches to an idea, and rejects HTML", async () => {
    const base = mkdtempSync(join(tmpdir(), "mind-media-api-"));
    const mediaDir = join(base, "media");
    const backupDir = join(base, "backups");
    const h = harness({ captureToken: "test-secret", mediaDir, backupDir });
    try {
      const anchor = h.store.createNode({ title: "Anchor", body: "anchor body", x: 0, y: 0 });

      const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      const pngForm = new FormData();
      pngForm.append("file", new File([pngBytes], "cover.png", { type: "image/png" }));
      pngForm.append("attach_to_node_id", anchor.id);
      const pngResponse = await uploadRequest(h.app, "/api/media", pngForm, bearer);
      expect(pngResponse.status).toBe(201);
      const pngBody = MediaUploadEnvelope.parse(await pngResponse.json());
      expect(pngBody.fallback).toBe(true);
      expect(pngBody.capture.source).toBe("web");
      expect(pngBody.capture.raw_text).toBe("[file: cover.png]");
      expect(pngBody.node.kind).toBe("source");
      expect(pngBody.node.source?.domain).toBe("local");
      expect(pngBody.node.source?.site_name).toBe("cover.png");
      expect(pngBody.node.source?.media_kind).toBe("image");
      expect(pngBody.node.source?.mime_type).toBe("image/png");
      expect(pngBody.node.source?.file_name).toBe("cover.png");
      expect(pngBody.node.source?.size_bytes).toBe(pngBytes.length);
      expect(pngBody.node.source?.image_url).toBe(pngBody.node.source?.url);
      expect(pngBody.node.source?.extracted_text).toBeNull();
      expect(
        pngBody.edges.some(
          (edge) =>
            edge.from_node_id === anchor.id &&
            edge.to_node_id === pngBody.node.id &&
            edge.relation === "part_of" &&
            edge.reason === "Attached source",
        ),
      ).toBe(true);
      const pngFilename = pngBody.node.source?.url?.slice("/api/media/".length);
      expect(pngFilename).toBeDefined();
      expect(existsSync(join(mediaDir, pngFilename!))).toBe(true);
      expect(existsSync(join(backupDir, "media", pngFilename!))).toBe(true);

      const mdText = "# Reading notes\n\nFocused work compounds.";
      const mdForm = new FormData();
      mdForm.append("file", new File([mdText], "notes.md", { type: "text/markdown" }));
      mdForm.append("note", "reading notes");
      mdForm.append("attach_to_node_id", anchor.id);
      const mdResponse = await uploadRequest(h.app, "/api/media", mdForm, bearer);
      expect(mdResponse.status).toBe(201);
      const mdBody = MediaUploadEnvelope.parse(await mdResponse.json());
      expect(mdBody.capture.raw_text).toBe("[file: notes.md] reading notes");
      expect(mdBody.node.source?.media_kind).toBe("text");
      expect(mdBody.node.source?.mime_type).toBe("text/markdown; charset=utf-8");
      expect(mdBody.node.source?.description).toBe("reading notes");
      expect(mdBody.node.source?.extracted_text).toBe(mdText);
      expect(
        mdBody.edges.some(
          (edge) =>
            edge.from_node_id === anchor.id &&
            edge.to_node_id === mdBody.node.id &&
            edge.relation === "part_of",
        ),
      ).toBe(true);
      expect(h.store.listSnapshots()[0]?.actor).toBe("llm_auto_add");

      const htmlForm = new FormData();
      htmlForm.append("file", new File(["<script>alert(1)</script>"], "evil.html", { type: "text/html" }));
      const htmlResponse = await uploadRequest(h.app, "/api/media", htmlForm, bearer);
      expect(htmlResponse.status).toBe(400);
      const htmlError = (await htmlResponse.json()) as { error: string };
      expect(htmlError.error).toContain("Unsupported media type");

      const missingForm = new FormData();
      missingForm.append("note", "no file attached");
      const missingResponse = await uploadRequest(h.app, "/api/media", missingForm, bearer);
      expect(missingResponse.status).toBe(400);

      expect(h.store.getGraph().nodes.filter((node) => node.kind === "source")).toHaveLength(2);
    } finally {
      h.store.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("GET /api/media/:filename enforces auth, streams safe bytes, recovers from backup, and rejects traversal", async () => {
    const PASSWORD = "correct horse battery staple";
    const base = mkdtempSync(join(tmpdir(), "mind-media-get-"));
    const mediaDir = join(base, "media");
    const backupDir = join(base, "backups");
    const h = harness({ authPassword: PASSWORD, mediaDir, backupDir });
    try {
      const login = await request(h.app, "POST", "/api/auth/login", { body: { password: PASSWORD } });
      expect(login.status).toBe(200);
      const cookie = sessionCookie(login);

      const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      const uploadForm = new FormData();
      uploadForm.append("file", new File([pngBytes], "shot.png", { type: "image/png" }));
      const anonymousUpload = await uploadRequest(h.app, "/api/media", uploadForm);
      expect(anonymousUpload.status).toBe(401);

      const uploaded = await uploadRequest(h.app, "/api/media", uploadForm, { cookie });
      expect(uploaded.status).toBe(201);
      const uploadedBody = MediaUploadEnvelope.parse(await uploaded.json());
      const url = uploadedBody.node.source?.url;
      expect(url).toBeDefined();
      const filename = url!.slice("/api/media/".length);
      expect(filename).toMatch(/^media_[a-f0-9-]+\.png$/);

      const anonymous = await request(h.app, "GET", `/api/media/${filename}`);
      expect(anonymous.status).toBe(401);
      expect(await anonymous.json()).toEqual({ error: "Unauthorized" });
      const spoofed = await request(h.app, "GET", `/api/media/${filename}`, { headers: spoofedCfAccess });
      expect(spoofed.status).toBe(401);

      const served = await request(h.app, "GET", `/api/media/${filename}`, { headers: { cookie } });
      expect(served.status).toBe(200);
      expect(served.headers.get("content-type")).toBe("image/png");
      expect(served.headers.get("content-disposition")).toBe("inline");
      expect(served.headers.get("x-content-type-options")).toBe("nosniff");
      expect(served.headers.get("cache-control")).toBe("private, max-age=86400");
      const servedBytes = new Uint8Array(await served.arrayBuffer());
      expect([...servedBytes]).toEqual([...pngBytes]);

      rmSync(join(mediaDir, filename));
      const recovered = await request(h.app, "GET", `/api/media/${filename}`, { headers: { cookie } });
      expect(recovered.status).toBe(200);
      expect([...new Uint8Array(await recovered.arrayBuffer())]).toEqual([...pngBytes]);

      for (const path of [
        "/api/media/..%2Fsecret",
        "/api/media/foo/bar.png",
        "/api/media/media_deadbeef.png",
        "/api/media/evil.html",
      ]) {
        const missing = await request(h.app, "GET", path, { headers: { cookie } });
        expect(missing.status).toBe(404);
      }
    } finally {
      h.store.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("GET /api/snapshots/:id returns parsed snapshot graph state, requires auth, and 404s unknown IDs", async () => {
    const PASSWORD = "correct horse battery staple";
    const h = harness({ authPassword: PASSWORD });
    try {
      const node = h.store.createNode({
        title: "Snapshot idea",
        body: "snapshot body",
        x: 1,
        y: 2,
        themes: ["History"],
      });
      const cluster = h.store.createCluster({ title: "Snapshot cluster", node_ids: [node.id] });
      const task = h.store.createTask({ title: "Snapshot task", linked_node_ids: [node.id] });
      const snapshot = h.store.writeSnapshot("user", "snapshot detail baseline");

      h.store.createNode({ title: "After snapshot", body: "newer body", x: 100, y: 200 });
      h.store.createTask({ title: "Later task" });

      const anonymous = await request(h.app, "GET", `/api/snapshots/${snapshot.id}`);
      expect(anonymous.status).toBe(401);
      expect(await anonymous.json()).toEqual({ error: "Unauthorized" });

      const login = await request(h.app, "POST", "/api/auth/login", { body: { password: PASSWORD } });
      expect(login.status).toBe(200);
      const cookie = sessionCookie(login);

      const detailResponse = await request(h.app, "GET", `/api/snapshots/${snapshot.id}`, {
        headers: { cookie },
      });
      expect(detailResponse.status).toBe(200);
      const detail = SnapshotDetailSchema.parse(await detailResponse.json());
      expect(detail.snapshot.id).toBe(snapshot.id);
      expect(detail.snapshot.summary).toBe("snapshot detail baseline");
      expect(detail.state.nodes.map((item) => item.title)).toEqual(["Snapshot idea"]);
      expect(detail.state.clusters.map((item) => item.title)).toEqual(["Snapshot cluster"]);
      expect(detail.state.tasks.map((item) => item.title)).toEqual(["Snapshot task"]);
      expect(detail.state.tasks[0]?.linked_node_ids).toEqual([node.id]);
      expect(detail.state.insights).toEqual([]);
      expect(detail.state.suggestions).toEqual([]);
      expect(detail.state.nodes[0]?.cluster_id).toBe(cluster.id);
      expect(detail.state.nodes[0]?.themes).toEqual(["History"]);

      const missing = await request(h.app, "GET", "/api/snapshots/snap_missing", { headers: { cookie } });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ error: "Snapshot not found" });
    } finally {
      h.store.close();
    }
  });
});

describe("HTTP API research endpoints", () => {
  function planResponse(queries: string[] = ["query"]): string {
    return JSON.stringify({ should_research: true, reason: "manual", queries });
  }

  function synthesisResponse(url: string, whyRelevant = "Why relevant"): string {
    return JSON.stringify({
      worth_adding: true,
      summary: "Grounded summary.",
      solutions: [
        {
          title: "Solution",
          summary: "Solution summary.",
          tradeoffs: "Tradeoffs.",
          citation_urls: [url],
        },
      ],
      selected_sources: [{ url, why_relevant: whyRelevant }],
    });
  }

  test("POST/DELETE /api/nodes/:id/research runs research, exposes graph flags, and removes brief plus auto sources", async () => {
    const store = new MindStore(":memory:");
    try {
      const idea = store.createNode({
        title: "Research this idea",
        body: "body",
        themes: ["Research"],
        x: 0,
        y: 0,
      });
      const url = "https://example.com/api-source";
      const llm = scriptedLlm([planResponse(), synthesisResponse(url)]);
      const searchClient = searchClientReturning([
        { title: "API Source", url, content: "content", engine: "brave" },
      ]);
      const previewFetch: typeof fetchUrlPreview = async (rawUrl: string) =>
        previewResultFor(rawUrl, "API Source Title");
      const service = ResearchService(store, llm, searchClient, { fetchPreview: previewFetch });
      const app = createApp({
        store,
        captureService: CaptureService(store, offlineLlm()),
        researchService: service,
        captureToken: "test-secret",
      });

      const researched = await request(app, "POST", `/api/nodes/${idea.id}/research`, { headers: bearer });
      expect(researched.status).toBe(200);
      const researchedBody = ResearchNodeEnvelope.parse(await researched.json());
      expect(researchedBody.brief?.status).toBe("ready");
      expect(researchedBody.added_sources).toHaveLength(1);
      expect(researchedBody.added_sources[0]?.kind).toBe("source");
      expect(researchedBody.added_sources[0]?.source?.read).toBe(false);
      const sourceId = researchedBody.added_sources[0]!.id;
      expect(researchedBody.brief?.citations[0]?.node_id).toBe(sourceId);
      expect(researchedBody.brief?.auto_added_source_ids).toEqual([sourceId]);
      expect(researchedBody.graph.research_enabled).toBe(true);
      expect(researchedBody.graph.researching_ids).toEqual([]);
      expect(researchedBody.graph.nodes.some((node) => node.id === sourceId)).toBe(true);

      const graphResponse = await request(app, "GET", "/api/graph", { headers: bearer });
      expect(graphResponse.status).toBe(200);
      const graphBody = GraphSchema.parse(await graphResponse.json());
      expect(graphBody.research_enabled).toBe(true);
      expect(graphBody.researching_ids).toEqual([]);
      expect(graphBody.nodes.find((node) => node.id === idea.id)?.research?.status).toBe("ready");

      const dismissed = await request(app, "DELETE", `/api/nodes/${idea.id}/research?removeSources=1`, {
        headers: bearer,
      });
      expect(dismissed.status).toBe(200);
      const dismissedBody = DismissNodeResearchEnvelope.parse(await dismissed.json());
      expect(dismissedBody.node.research).toBeNull();
      expect(dismissedBody.archived_source_ids).toEqual([sourceId]);
      expect(dismissedBody.graph.nodes.some((node) => node.id === sourceId)).toBe(false);
      expect(dismissedBody.graph.research_enabled).toBe(true);
      expect(dismissedBody.graph.researching_ids).toEqual([]);
      expect(store.getGraph(true).nodes.find((node) => node.id === sourceId)?.status).toBe("archived");
      expect(store.listSnapshots()[0]?.summary).toBe("Removed research brief");

      // Default dismissal keeps auto-added sources active; JSON body remove_sources is honored too.
      const ideaDefault = store.createNode({ title: "Default dismiss", body: "body", x: 320, y: 0 });
      const srcDefault = store.createNode({
        title: "Default source",
        body: "source",
        kind: "source",
        source: previewResultFor("https://example.com/default-src", "Default source").source,
        x: 640,
        y: 0,
      });
      store.updateNode(ideaDefault.id, {
        research: {
          status: "ready",
          summary: "Brief",
          solutions: [],
          citations: [
            {
              url: "https://example.com/default-src",
              title: "Default source",
              domain: "example.com",
              node_id: srcDefault.id,
              why_relevant: "Why",
            },
          ],
          queries: ["q"],
          generated_at: "2026-01-01T00:00:00.000Z",
          auto_added_source_ids: [srcDefault.id],
          error: null,
        },
      });
      const defaultDismissed = await request(app, "DELETE", `/api/nodes/${ideaDefault.id}/research`, {
        headers: bearer,
      });
      expect(defaultDismissed.status).toBe(200);
      const defaultBody = DismissNodeResearchEnvelope.parse(await defaultDismissed.json());
      expect(defaultBody.node.research).toBeNull();
      expect(defaultBody.archived_source_ids).toEqual([]);
      expect(store.getNode(srcDefault.id)?.status).toBe("active");

      const ideaBodyRemove = store.createNode({ title: "Body dismiss", body: "body", x: 960, y: 0 });
      const srcBody = store.createNode({
        title: "Body source",
        body: "source",
        kind: "source",
        source: previewResultFor("https://example.com/body-src", "Body source").source,
        x: 1280,
        y: 0,
      });
      store.updateNode(ideaBodyRemove.id, {
        research: {
          status: "ready",
          summary: "Brief",
          solutions: [],
          citations: [],
          queries: [],
          generated_at: "2026-01-01T00:00:00.000Z",
          auto_added_source_ids: [srcBody.id],
          error: null,
        },
      });
      const bodyDismissed = await request(app, "DELETE", `/api/nodes/${ideaBodyRemove.id}/research`, {
        body: { remove_sources: true },
        headers: bearer,
      });
      expect(bodyDismissed.status).toBe(200);
      const bodyDismissedBody = DismissNodeResearchEnvelope.parse(await bodyDismissed.json());
      expect(bodyDismissedBody.archived_source_ids).toEqual([srcBody.id]);
      expect(store.getNode(srcBody.id)?.status).toBe("archived");

      const missing = await request(app, "DELETE", "/api/nodes/node_missing/research", { headers: bearer });
      expect(missing.status).toBe(404);
    } finally {
      store.close();
    }
  });

  test("POST /api/nodes/:id/research?async=1 returns 202 immediately and completes in the background", async () => {
    const store = new MindStore(":memory:");
    try {
      const idea = store.createNode({ title: "Async research idea", body: "body", x: 0, y: 0 });
      const url = "https://example.com/async-source";
      let resolvePlan!: (value: string) => void;
      const planPromise = new Promise<string>((resolve) => {
        resolvePlan = resolve;
      });
      let llmCalls = 0;
      const llm: LlmClient = {
        async chatJson() {
          llmCalls += 1;
          if (llmCalls === 1) return planPromise;
          return synthesisResponse(url);
        },
      };
      const searchClient = searchClientReturning([
        { title: "Async Source", url, content: "content", engine: "brave" },
      ]);
      const previewFetch: typeof fetchUrlPreview = async (rawUrl: string) =>
        previewResultFor(rawUrl, "Async Source Title");
      const service = ResearchService(store, llm, searchClient, { fetchPreview: previewFetch });
      const app = createApp({
        store,
        captureService: CaptureService(store, offlineLlm()),
        researchService: service,
        captureToken: "test-secret",
      });

      const started = await request(app, "POST", `/api/nodes/${idea.id}/research?async=1`, {
        headers: bearer,
      });
      expect(started.status).toBe(202);
      const startedBody = ResearchStartEnvelope.parse(await started.json());
      expect(startedBody.started).toBe(true);
      expect(startedBody.graph.research_enabled).toBe(true);
      expect(startedBody.graph.researching_ids).toContain(idea.id);
      expect(service.getActiveTargetIds()).toContain(idea.id);
      expect(llmCalls).toBe(1);

      const midFlightGraph = await request(app, "GET", "/api/graph", { headers: bearer });
      expect(midFlightGraph.status).toBe(200);
      expect(GraphSchema.parse(await midFlightGraph.json()).researching_ids).toContain(idea.id);

      resolvePlan(planResponse(["async query"]));
      await waitForResearchIdle(service);
      expect(service.getActiveTargetIds()).toEqual([]);
      expect(store.getNode(idea.id)?.research?.status).toBe("ready");
      expect(store.getNode(idea.id)?.research?.auto_added_source_ids).toHaveLength(1);

      const settledGraph = await request(app, "GET", "/api/graph", { headers: bearer });
      expect(settledGraph.status).toBe(200);
      const settledBody = GraphSchema.parse(await settledGraph.json());
      expect(settledBody.researching_ids).toEqual([]);
      expect(settledBody.nodes.find((node) => node.id === idea.id)?.research?.status).toBe("ready");
      expect(settledBody.nodes.some((node) => node.kind === "source" && node.title === "Async Source Title")).toBe(
        true,
      );
    } finally {
      store.close();
    }
  });

  test("POST/DELETE /api/clusters/:id/research attaches the brief to the cluster and removes brief plus auto sources", async () => {
    const store = new MindStore(":memory:");
    try {
      const lead = store.createNode({ title: "Cluster lead", body: "lead body", x: 0, y: 0 });
      const cluster = store.createCluster({
        title: "API cluster",
        summary: "Cluster summary",
        node_ids: [lead.id],
      });
      const url = "https://example.com/cluster-api-source";
      const llm = scriptedLlm([planResponse(["cluster query"]), synthesisResponse(url, "Cluster why")]);
      const searchClient = searchClientReturning([
        { title: "Cluster source", url, content: "content", engine: "brave" },
      ]);
      const previewFetch: typeof fetchUrlPreview = async (rawUrl: string) =>
        previewResultFor(rawUrl, "Cluster Source Title");
      const service = ResearchService(store, llm, searchClient, { fetchPreview: previewFetch });
      const app = createApp({
        store,
        captureService: CaptureService(store, offlineLlm()),
        researchService: service,
        captureToken: "test-secret",
      });

      const researched = await request(app, "POST", `/api/clusters/${cluster.id}/research`, {
        headers: bearer,
      });
      expect(researched.status).toBe(200);
      const researchedBody = ResearchClusterEnvelope.parse(await researched.json());
      expect(researchedBody.brief?.status).toBe("ready");
      expect(researchedBody.added_sources).toHaveLength(1);
      const sourceId = researchedBody.added_sources[0]!.id;
      expect(researchedBody.added_sources[0]?.cluster_id).toBe(cluster.id);
      expect(researchedBody.brief?.citations[0]?.node_id).toBe(sourceId);
      expect(researchedBody.graph.clusters.find((item) => item.id === cluster.id)?.research?.status).toBe("ready");
      expect(
        researchedBody.graph.edges.some(
          (edge) =>
            edge.from_node_id === sourceId && edge.to_node_id === lead.id && edge.relation === "supports",
        ),
      ).toBe(true);
      expect(researchedBody.graph.research_enabled).toBe(true);
      expect(researchedBody.graph.researching_ids).toEqual([]);

      const dismissed = await request(app, "DELETE", `/api/clusters/${cluster.id}/research?removeSources=1`, {
        headers: bearer,
      });
      expect(dismissed.status).toBe(200);
      const dismissedBody = DismissClusterResearchEnvelope.parse(await dismissed.json());
      expect(dismissedBody.cluster.research).toBeNull();
      expect(dismissedBody.archived_source_ids).toEqual([sourceId]);
      expect(dismissedBody.graph.nodes.some((node) => node.id === sourceId)).toBe(false);
      expect(dismissedBody.graph.clusters.find((item) => item.id === cluster.id)?.research).toBeNull();
      expect(dismissedBody.graph.research_enabled).toBe(true);
      expect(dismissedBody.graph.researching_ids).toEqual([]);
      expect(store.getGraph(true).nodes.find((node) => node.id === sourceId)?.status).toBe("archived");

      const defaultDismissed = await request(app, "DELETE", `/api/clusters/${cluster.id}/research`, {
        headers: bearer,
      });
      expect(defaultDismissed.status).toBe(200);
      expect(DismissClusterResearchEnvelope.parse(await defaultDismissed.json()).archived_source_ids).toEqual([]);

      const missing = await request(app, "DELETE", "/api/clusters/clu_missing/research", { headers: bearer });
      expect(missing.status).toBe(404);
    } finally {
      store.close();
    }
  });

  test("POST /api/capture returns immediately with researching_ids while GET /api/graph exposes research flags", async () => {
    const store = new MindStore(":memory:");
    try {
      const captureAnalysis = {
        nodes_to_add: [
          {
            temp_id: "t1",
            title: "Build a lamp",
            body: "Design a dimmable desk lamp",
            themes: ["Build"],
          },
        ],
        edges_to_add: [],
        clusters_to_create: [],
        theme_updates: [],
        proposals: [],
      };
      const captureService = CaptureService(store, scriptedLlm([JSON.stringify(captureAnalysis)]));

      let resolvePlan!: (value: string) => void;
      const planPromise = new Promise<string>((resolve) => {
        resolvePlan = resolve;
      });
      const researchLlm: LlmClient = {
        async chatJson() {
          return planPromise;
        },
      };
      const service = ResearchService(store, researchLlm, searchClientReturning([], true));
      const app = createApp({
        store,
        captureService,
        researchService: service,
        captureToken: "test-secret",
      });

      const captureResponse = await request(app, "POST", "/api/capture", {
        body: { text: "Build a dimmable lamp for my desk", source: "web" },
        headers: bearer,
      });
      expect(captureResponse.status).toBe(201);
      const captureBody = CaptureEnvelope.parse(await captureResponse.json());
      expect(captureBody.fallback).toBe(false);
      expect(captureBody.nodes).toHaveLength(1);
      const nodeId = captureBody.nodes[0]!.id;
      expect(captureBody.graph.research_enabled).toBe(true);
      expect(captureBody.graph.researching_ids).toContain(nodeId);
      expect(service.getActiveTargetIds()).toContain(nodeId);

      const graphResponse = await request(app, "GET", "/api/graph", { headers: bearer });
      expect(graphResponse.status).toBe(200);
      const graphBody = GraphSchema.parse(await graphResponse.json());
      expect(graphBody.research_enabled).toBe(true);
      expect(graphBody.researching_ids).toContain(nodeId);

      resolvePlan(JSON.stringify({ should_research: false, reason: "triage", queries: [] }));
      await waitForResearchIdle(service);
      expect(service.getActiveTargetIds()).toEqual([]);
      expect(store.getNode(nodeId)?.research).toBeNull();
      expect(store.listSnapshots()).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test("POST research endpoints return 400 when unconfigured or targeting a source node", async () => {
    const unconfiguredStore = new MindStore(":memory:");
    try {
      const idea = unconfiguredStore.createNode({ title: "Unconfigured idea", body: "body", x: 0, y: 0 });
      const cluster = unconfiguredStore.createCluster({ title: "Unconfigured cluster" });
      const unconfiguredService = ResearchService(
        unconfiguredStore,
        scriptedLlm(["{}"]),
        new SearxngClient({ baseUrl: "" }),
      );
      const app = createApp({
        store: unconfiguredStore,
        captureService: CaptureService(unconfiguredStore, offlineLlm()),
        researchService: unconfiguredService,
        captureToken: "test-secret",
      });

      const nodeResponse = await request(app, "POST", `/api/nodes/${idea.id}/research`, { headers: bearer });
      expect(nodeResponse.status).toBe(400);
      expect(await nodeResponse.json()).toEqual({ error: "Research is not configured (SEARXNG_URL is not set)" });

      const clusterResponse = await request(app, "POST", `/api/clusters/${cluster.id}/research`, {
        headers: bearer,
      });
      expect(clusterResponse.status).toBe(400);
      expect(await clusterResponse.json()).toEqual({
        error: "Research is not configured (SEARXNG_URL is not set)",
      });

      const missingNode = await request(app, "POST", "/api/nodes/node_missing/research", { headers: bearer });
      expect(missingNode.status).toBe(404);
      const missingCluster = await request(app, "POST", "/api/clusters/clu_missing/research", {
        headers: bearer,
      });
      expect(missingCluster.status).toBe(404);
    } finally {
      unconfiguredStore.close();
    }

    const configuredStore = new MindStore(":memory:");
    try {
      const source = configuredStore.createNode({
        title: "Source target",
        body: "source",
        kind: "source",
        source: previewResultFor("https://example.com/target-source", "Target source").source,
        x: 0,
        y: 0,
      });
      let llmCalls = 0;
      const configuredService = ResearchService(
        configuredStore,
        {
          async chatJson() {
            llmCalls += 1;
            return "{}";
          },
        },
        searchClientReturning([], true),
      );
      const app = createApp({
        store: configuredStore,
        captureService: CaptureService(configuredStore, offlineLlm()),
        researchService: configuredService,
        captureToken: "test-secret",
      });
      const sourceResponse = await request(app, "POST", `/api/nodes/${source.id}/research`, {
        headers: bearer,
      });
      expect(sourceResponse.status).toBe(400);
      expect((await sourceResponse.json() as { error: string }).error).toContain("idea");
      expect(llmCalls).toBe(0);
    } finally {
      configuredStore.close();
    }

    const h = harness({ captureToken: "test-secret" });
    try {
      const idea = h.store.createNode({ title: "No service idea", body: "body", x: 0, y: 0 });
      const response = await request(h.app, "POST", `/api/nodes/${idea.id}/research`, { headers: bearer });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Research is not configured (SEARXNG_URL is not set)" });
    } finally {
      h.store.close();
    }
  });
});
