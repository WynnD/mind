import { afterEach, beforeEach, describe, expect, setSystemTime, test, vi } from "bun:test";
import { MindStore } from "../src/db/store";
import type { MindNode, SourceMeta } from "../src/db/types";
import { NODE_GAP_X, NODE_GAP_Y, NODE_WIDTH, estimateNodeHeight } from "../src/layout";
import type { LlmClient } from "../src/llm/client";
import { RESEARCH_PLAN_SYSTEM_PROMPT, RESEARCH_SYNTHESIS_SYSTEM_PROMPT } from "../src/llm/prompts";
import {
  ResearchNotConfiguredError,
  ResearchNotFoundError,
  ResearchService,
  ResearchValidationError,
  type ResearchServiceHandle,
} from "../src/services/research";
import { SearxngClient, type SearchClient, type SearchResult } from "../src/services/searxng";
import { fetchUrlPreview, type UrlPreviewResult } from "../src/services/url-preview";

interface LlmCall {
  systemPrompt: string;
  userPrompt: string;
  model?: string;
  tier?: "fast" | "thinking";
  maxTokens?: number;
}

function scriptedLlm(responses: string[]): { llm: LlmClient; calls: LlmCall[] } {
  const calls: LlmCall[] = [];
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

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as unknown as typeof fetch;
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

interface SearchCall {
  query: string;
  maxResults?: number;
}

function mappedSearchClient(
  resultsByQuery: Record<string, SearchResult[]>,
  configured = true,
): { client: SearchClient; calls: SearchCall[] } {
  const calls: SearchCall[] = [];
  const client: SearchClient = {
    isConfigured: () => configured,
    async search(query, opts) {
      calls.push({ query, ...(opts?.maxResults !== undefined ? { maxResults: opts.maxResults } : {}) });
      return resultsByQuery[query] ?? [];
    },
  };
  return { client, calls };
}

function previewResult(url: string, title: string, overrides: Partial<SourceMeta> = {}): UrlPreviewResult {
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
    ...overrides,
  };
  return { title, source };
}

function previewMap(map: Record<string, UrlPreviewResult>): {
  fetchPreview: typeof fetchUrlPreview;
  calls: string[];
} {
  const calls: string[] = [];
  const fetchPreview: typeof fetchUrlPreview = async (rawUrl: string) => {
    calls.push(rawUrl);
    const result = map[rawUrl];
    if (result === undefined) throw new Error(`Unexpected preview fetch: ${rawUrl}`);
    return result;
  };
  return { fetchPreview, calls };
}

function assertNoOverlap(nodes: MindNode[]): void {
  for (let first = 0; first < nodes.length; first += 1) {
    for (let second = first + 1; second < nodes.length; second += 1) {
      const a = nodes[first]!;
      const b = nodes[second]!;
      const heightA = estimateNodeHeight(a);
      const heightB = estimateNodeHeight(b);
      const separated =
        Math.abs(a.x - b.x) >= NODE_WIDTH + NODE_GAP_X ||
        Math.abs(a.y - b.y) >= (heightA + heightB) / 2 + NODE_GAP_Y;
      expect(separated).toBe(true);
    }
  }
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForIdle(service: ResearchServiceHandle, attempts = 200): Promise<void> {
  for (let index = 0; index < attempts; index += 1) {
    if (service.getActiveTargetIds().length === 0) return;
    await Promise.resolve();
  }
  throw new Error("research service did not clear in-flight IDs");
}

describe("SearxngClient", () => {
  test("reads SEARXNG_URL, trims trailing slashes, and reports isConfigured", () => {
    const previous = process.env.SEARXNG_URL;
    try {
      delete process.env.SEARXNG_URL;
      expect(new SearxngClient().isConfigured()).toBe(false);
      expect(SearxngClient().isConfigured()).toBe(false);
      expect(new SearxngClient({ baseUrl: "   " }).isConfigured()).toBe(false);

      process.env.SEARXNG_URL = "  http://searx.local///  ";
      const fromEnv = new SearxngClient();
      expect(fromEnv.isConfigured()).toBe(true);
      expect(fromEnv.baseUrl).toBe("http://searx.local");

      const overridden = new SearxngClient({ baseUrl: "" });
      expect(overridden.isConfigured()).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.SEARXNG_URL;
      else process.env.SEARXNG_URL = previous;
    }
  });

  test("builds the query URL, parses JSON, dedupes normalized URLs, and caps results", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const fetchFn = mockFetch(async (url, init) => {
      seen.push({ url, ...(init !== undefined ? { init } : {}) });
      return Response.json({
        results: [
          { url: "https://EXAMPLE.com/page#frag", title: "First", content: "one", engine: "brave" },
          { url: "https://example.com/page", title: "Duplicate", content: "dup", engine: "duck" },
          { url: "", title: "Empty", content: "", engine: "" },
          { url: "ftp://example.com/file", title: "Bad scheme", content: "", engine: "" },
          { url: "http://example.com/second", title: "Second", content: "two", engine: "brave" },
          { url: "https://example.com/third", title: "Third", content: "three", engine: "brave" },
          { url: "https://example.com/fourth", title: "Fourth", content: "four", engine: "brave" },
          { url: "https://example.com/fifth", title: "Fifth", content: "five", engine: "brave" },
          { url: "https://example.com/sixth", title: "Sixth", content: "six", engine: "brave" },
          { url: "https://example.com/seventh", title: "Seventh", content: "seven", engine: "brave" },
        ],
      });
    });

    const client = new SearxngClient({
      baseUrl: "http://searx.local/",
      timeoutMs: 2500,
      fetchFn,
    });

    const capped = await client.search("build a lamp", { maxResults: 2 });
    expect(capped).toEqual([
      { title: "First", url: "https://example.com/page", content: "one", engine: "brave" },
      { title: "Second", url: "http://example.com/second", content: "two", engine: "brave" },
    ]);
    expect(seen[0]?.url).toBe("http://searx.local/search?q=build%20a%20lamp&format=json&language=en");
    const headers = seen[0]?.init?.headers as Record<string, string> | undefined;
    expect(headers?.Accept).toBe("application/json");
    expect(seen[0]?.init?.signal).toBeInstanceOf(AbortSignal);

    const defaults = await client.search("default cap");
    expect(defaults).toHaveLength(6);
    expect(defaults.map((item) => item.url)).toEqual([
      "https://example.com/page",
      "http://example.com/second",
      "https://example.com/third",
      "https://example.com/fourth",
      "https://example.com/fifth",
      "https://example.com/sixth",
    ]);
  });

  test("throws when unconfigured or when SearXNG responds non-OK", async () => {
    const unconfigured = new SearxngClient({ baseUrl: "" });
    const notConfiguredErr = await failureOf(unconfigured.search("anything"));
    expect(notConfiguredErr.message).toContain("SEARXNG_URL");

    const fetchFn = mockFetch(async () => new Response("upstream down", { status: 503 }));
    const client = new SearxngClient({ baseUrl: "http://searx.local", fetchFn });
    const okResult = await failureOf(client.search("failure"));
    expect(okResult.message).toContain("503");
  });
});

describe("ResearchService.researchNode manual pipeline", () => {
  let store: MindStore;

  beforeEach(() => {
    store = new MindStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  test("plans, searches, fetches candidates, grounds synthesis, adds linked sources, persists the brief, and snapshots", async () => {
    const node = store.createNode({
      title: "Build a local research pipeline",
      body: "Use SearXNG and readable extraction to ground ideas.",
      themes: ["Research", "AI", "Tools", "Extra"],
      x: 0,
      y: 0,
    });
    const urlA = "https://docs.example.com/guide";
    const urlB = "https://github.com/example/project";
    const urlC = "https://blog.example.com/post";
    const hallucinated = "https://invented.example.com/nope";

    const plan = {
      should_research: true,
      reason: "technical build idea",
      queries: ["local research pipeline", "searxng readability extraction"],
    };
    const synthesis = {
      worth_adding: true,
      summary: "Prior art combines SearXNG search with readable extraction and grounded synthesis.",
      solutions: [
        {
          title: "Search then extract",
          summary: "Fetch top candidates and extract readable text before synthesis.",
          tradeoffs: "Slower but grounded.",
          citation_urls: [urlA, hallucinated],
        },
      ],
      selected_sources: [
        { url: urlA, why_relevant: "Primary guide for the approach." },
        { url: hallucinated, why_relevant: "Hallucinated source." },
        { url: urlB, why_relevant: "Reference implementation on GitHub." },
      ],
    };

    const { llm, calls } = scriptedLlm([JSON.stringify(plan), JSON.stringify(synthesis)]);
    const searchState = mappedSearchClient({
      "local research pipeline": [
        { title: "Guide", url: `${urlA}#section`, content: "guide content", engine: "brave" },
        { title: "Repo", url: urlB, content: "repo content", engine: "github" },
      ],
      "searxng readability extraction": [
        { title: "Duplicate guide", url: urlA, content: "duplicate", engine: "duck" },
        { title: "Blog", url: urlC, content: "blog content", engine: "brave" },
      ],
    });
    const previews = previewMap({
      [urlA]: previewResult(urlA, "Official Guide", {
        image_url: "https://docs.example.com/cover.png",
      }),
      [urlB]: previewResult(urlB, "GitHub Repo"),
      [urlC]: previewResult(urlC, "Engineering Blog"),
    });

    const service = ResearchService(store, llm, searchState.client, { fetchPreview: previews.fetchPreview });
    const result = await service.researchNode(node.id, { trigger: "manual" });

    expect(result.status).toBe("ready");
    expect(result.brief).not.toBeNull();
    const brief = result.brief!;
    expect(brief.status).toBe("ready");
    expect(brief.summary).toBe(synthesis.summary);
    expect(brief.error).toBeNull();
    expect(brief.queries).toEqual(plan.queries);
    expect(brief.solutions).toHaveLength(1);
    expect(brief.solutions[0]?.citation_urls).toEqual([urlA]);
    expect(brief.citations.map((citation) => citation.url)).toEqual([urlA, urlB]);
    expect(brief.citations.some((citation) => citation.url === hallucinated)).toBe(false);
    expect(brief.citations[0]?.title).toBe("Official Guide");
    expect(brief.citations[0]?.domain).toBe("docs.example.com");
    expect(brief.citations[0]?.why_relevant).toBe("Primary guide for the approach.");

    expect(result.added_sources).toHaveLength(2);
    expect(brief.auto_added_source_ids).toEqual(result.added_sources.map((source) => source.id));
    for (const citation of brief.citations) {
      const sourceNode = result.added_sources.find((source) => source.id === citation.node_id);
      expect(sourceNode).toBeDefined();
      expect(sourceNode?.kind).toBe("source");
      expect(sourceNode?.source?.read).toBe(false);
      expect(sourceNode?.source?.url).toBe(citation.url);
      expect(sourceNode?.source?.fetch_error).toBeNull();
      expect(sourceNode?.source?.extracted_text).toContain("Grounded technical content");
      expect(sourceNode?.cluster_id).toBe(node.cluster_id);
      expect(sourceNode?.themes).toEqual(["Research", "AI", "Tools"]);
    }

    const graph = store.getGraph();
    const addedIds = new Set(result.added_sources.map((source) => source.id));
    const supportEdges = graph.edges.filter(
      (edge) =>
        addedIds.has(edge.from_node_id) &&
        edge.to_node_id === node.id &&
        edge.relation === "supports",
    );
    expect(supportEdges).toHaveLength(2);
    expect(supportEdges.every((edge) => edge.strength === 3)).toBe(true);
    expect(supportEdges.map((edge) => edge.reason).sort()).toEqual(
      ["Primary guide for the approach.", "Reference implementation on GitHub."].sort(),
    );
    assertNoOverlap(graph.nodes);

    const persistedNode = store.getNode(node.id);
    expect(persistedNode?.research).toEqual(brief);
    expect(persistedNode?.research?.status).toBe("ready");

    expect(calls).toHaveLength(2);
    expect(calls[0]?.systemPrompt).toBe(RESEARCH_PLAN_SYSTEM_PROMPT);
    expect(calls[0]?.tier).toBe("fast");
    expect(calls[0]?.maxTokens).toBe(4096);
    expect(calls[0]?.userPrompt).toContain(node.title);
    expect(calls[0]?.userPrompt).toContain(node.body);
    expect(calls[0]?.userPrompt).toContain("force_research: true");
    expect(calls[1]?.systemPrompt).toBe(RESEARCH_SYNTHESIS_SYSTEM_PROMPT);
    expect(calls[1]?.tier).toBe("thinking");
    expect(calls[1]?.maxTokens).toBe(65536);
    expect(calls[1]?.userPrompt).toContain(urlA);
    expect(calls[1]?.userPrompt).toContain("Grounded technical content");
    expect(calls[1]?.userPrompt).not.toContain(hallucinated);

    expect(searchState.calls.map((call) => call.query)).toEqual(plan.queries);
    expect(searchState.calls.every((call) => call.maxResults === 5)).toBe(true);
    expect(previews.calls).toEqual([urlA, urlB, urlC]);

    const snapshots = store.listSnapshots();
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]?.actor).toBe("llm_auto_add");
    expect(snapshots[0]?.summary).toBe("Researched: Build a local research pipeline (+2 sources)");
    expect(snapshots[1]?.actor).toBe("llm_auto_add");
    expect(snapshots[1]?.summary).toBe("Before research: Build a local research pipeline");
    expect(service.getActiveTargetIds()).toEqual([]);
  });

  test("reuses an active source with the same normalized URL and does not mark it auto-added", async () => {
    const idea = store.createNode({ title: "Idea", body: "idea body", x: 0, y: 0 });
    const existing = store.createNode({
      title: "Existing source",
      body: "existing body",
      kind: "source",
      source: previewResult("https://example.com/existing/", "Existing source").source,
      x: 320,
      y: 0,
    });
    const searchUrl = "https://example.com/existing";

    const plan = { should_research: true, reason: "manual", queries: ["existing source"] };
    const synthesis = {
      worth_adding: true,
      summary: "The existing source already covers the topic.",
      solutions: [
        {
          title: "Reuse the source",
          summary: "Link the pre-existing card instead of duplicating it.",
          tradeoffs: "",
          citation_urls: [searchUrl],
        },
      ],
      selected_sources: [{ url: searchUrl, why_relevant: "Already captured on the board." }],
    };
    const { llm } = scriptedLlm([JSON.stringify(plan), JSON.stringify(synthesis)]);
    const searchState = mappedSearchClient({
      "existing source": [{ title: "Existing", url: searchUrl, content: "content", engine: "brave" }],
    });
    const previews = previewMap({ [searchUrl]: previewResult(searchUrl, "Existing Preview") });
    const service = ResearchService(store, llm, searchState.client, { fetchPreview: previews.fetchPreview });

    const result = await service.researchNode(idea.id, { trigger: "manual" });
    expect(result.status).toBe("ready");
    const brief = result.brief!;
    expect(result.added_sources).toEqual([]);
    expect(brief.auto_added_source_ids).toEqual([]);
    expect(brief.citations).toHaveLength(1);
    expect(brief.citations[0]?.url).toBe(searchUrl);
    expect(brief.citations[0]?.node_id).toBe(existing.id);
    expect(brief.citations[0]?.why_relevant).toBe("Already captured on the board.");

    const graph = store.getGraph();
    expect(graph.nodes.filter((node) => node.kind === "source")).toHaveLength(1);
    expect(
      graph.edges.some(
        (edge) =>
          edge.from_node_id === existing.id &&
          edge.to_node_id === idea.id &&
          edge.relation === "supports" &&
          edge.reason === "Already captured on the board." &&
          edge.strength === 3,
      ),
    ).toBe(true);
    expect(store.listSnapshots()[0]?.summary).toBe("Researched: Idea (+0 sources)");
    expect(store.listSnapshots()[1]?.summary).toBe("Before research: Idea");
  });

  test("excludes URLs already linked to the node and fetches at most five unique candidates", async () => {
    const idea = store.createNode({ title: "Candidate cap", body: "body", x: 0, y: 0 });
    const linkedUrl = "https://linked.example.com/page";
    const linkedSource = store.createNode({
      title: "Linked source",
      body: "linked",
      kind: "source",
      source: previewResult(linkedUrl, "Linked").source,
      x: 320,
      y: 0,
    });
    store.createEdge({ from_node_id: linkedSource.id, to_node_id: idea.id, relation: "supports" });

    const newUrls = [
      "https://one.example.com/a",
      "https://two.example.com/a",
      "https://three.example.com/a",
      "https://four.example.com/a",
      "https://five.example.com/a",
      "https://six.example.com/a",
    ];
    const plan = { should_research: true, reason: "manual", queries: ["candidates"] };
    const synthesis = {
      worth_adding: true,
      summary: "One candidate was enough.",
      solutions: [
        {
          title: "Use one",
          summary: "Use the first fetched page.",
          tradeoffs: "",
          citation_urls: [newUrls[0]!],
        },
      ],
      selected_sources: [{ url: newUrls[0]!, why_relevant: "Best candidate." }],
    };
    const { llm } = scriptedLlm([JSON.stringify(plan), JSON.stringify(synthesis)]);
    const searchState = mappedSearchClient({
      candidates: [
        { title: "Linked", url: linkedUrl, content: "linked", engine: "brave" },
        ...newUrls.map((url, index) => ({
          title: `Candidate ${index + 1}`,
          url,
          content: "candidate",
          engine: "brave",
        })),
      ],
    });
    const previews = previewMap(
      Object.fromEntries(newUrls.map((url, index) => [url, previewResult(url, `Candidate ${index + 1}`)])) as Record<
        string,
        UrlPreviewResult
      >,
    );
    const service = ResearchService(store, llm, searchState.client, { fetchPreview: previews.fetchPreview });
    const result = await service.researchNode(idea.id, { trigger: "manual" });

    expect(result.status).toBe("ready");
    expect(previews.calls).toEqual(newUrls.slice(0, 5));
    expect(previews.calls).not.toContain(linkedUrl);
    expect(previews.calls).toHaveLength(5);
    expect(result.added_sources).toHaveLength(1);
    expect(result.added_sources[0]?.source?.url).toBe(newUrls[0]);
  });

  test("saves a skipped brief when no readable sources qualify or synthesis declines sources", async () => {
    const noSourcesIdea = store.createNode({ title: "Thin sources", body: "body", x: 0, y: 0 });
    const thinUrl = "https://thin.example.com/page";
    const plan = { should_research: true, reason: "manual", queries: ["thin"] };
    const { llm: thinLlm, calls: thinCalls } = scriptedLlm([JSON.stringify(plan)]);
    const thinSearch = mappedSearchClient({
      thin: [{ title: "Thin", url: thinUrl, content: "thin", engine: "brave" }],
    });
    const thinPreviews = previewMap({
      [thinUrl]: previewResult(thinUrl, "Thin", {
        extracted_text: "too short",
        description: "also short",
      }),
    });
    const thinService = ResearchService(store, thinLlm, thinSearch.client, {
      fetchPreview: thinPreviews.fetchPreview,
    });
    const thinResult = await thinService.researchNode(noSourcesIdea.id, { trigger: "manual" });
    expect(thinResult.status).toBe("skipped");
    expect(thinResult.brief).not.toBeNull();
    expect(thinResult.brief?.status).toBe("skipped");
    expect(thinResult.brief?.summary).toBe("No high-signal readable sources were found for this idea.");
    expect(thinResult.brief?.solutions).toEqual([]);
    expect(thinResult.brief?.citations).toEqual([]);
    expect(thinResult.brief?.queries).toEqual(["thin"]);
    expect(thinResult.brief?.auto_added_source_ids).toEqual([]);
    expect(thinResult.brief?.error).toBeNull();
    expect(thinResult.added_sources).toEqual([]);
    expect(thinCalls).toHaveLength(1);
    expect(store.getNode(noSourcesIdea.id)?.research).toEqual(thinResult.brief);
    expect(store.listSnapshots()).toHaveLength(1);
    expect(store.listSnapshots()[0]?.actor).toBe("llm_auto_add");
    expect(store.listSnapshots()[0]?.summary).toBe("Researched: Thin sources (+0 sources)");

    const declinedIdea = store.createNode({ title: "Declined sources", body: "body", x: 500, y: 0 });
    const usableUrl = "https://usable.example.com/page";
    const declinedPlan = { should_research: true, reason: "manual", queries: ["usable"] };
    const declinedSynthesis = {
      worth_adding: false,
      summary: "",
      solutions: [],
      selected_sources: [],
    };
    const { llm: declinedLlm } = scriptedLlm([
      JSON.stringify(declinedPlan),
      JSON.stringify(declinedSynthesis),
    ]);
    const declinedSearch = mappedSearchClient({
      usable: [{ title: "Usable", url: usableUrl, content: "usable", engine: "brave" }],
    });
    const declinedPreviews = previewMap({ [usableUrl]: previewResult(usableUrl, "Usable") });
    const declinedService = ResearchService(store, declinedLlm, declinedSearch.client, {
      fetchPreview: declinedPreviews.fetchPreview,
    });
    const declinedResult = await declinedService.researchNode(declinedIdea.id, { trigger: "manual" });
    expect(declinedResult.status).toBe("skipped");
    expect(declinedResult.brief?.status).toBe("skipped");
    expect(declinedResult.brief?.summary).toBe(
      "Search results did not contain high-value sources for this idea.",
    );
    expect(declinedResult.brief?.queries).toEqual(["usable"]);
    expect(store.getNode(declinedIdea.id)?.research?.status).toBe("skipped");
    expect(store.listSnapshots()).toHaveLength(2);
  });

  test("manual transient failures save an error brief with honest feedback", async () => {
    const node = store.createNode({ title: "Broken research", body: "body", x: 0, y: 0 });
    const { llm, calls } = scriptedLlm(["not valid json"]);
    const searchState = mappedSearchClient({});
    const previews = previewMap({});
    const service = ResearchService(store, llm, searchState.client, { fetchPreview: previews.fetchPreview });

    const result = await service.researchNode(node.id, { trigger: "manual" });
    expect(result.status).toBe("error");
    expect(result.brief).not.toBeNull();
    expect(result.brief?.status).toBe("error");
    expect(result.brief?.summary.length).toBeGreaterThan(0);
    expect(result.brief?.error?.length ?? 0).toBeGreaterThan(0);
    expect(result.brief?.solutions).toEqual([]);
    expect(result.brief?.citations).toEqual([]);
    expect(result.brief?.auto_added_source_ids).toEqual([]);
    expect(result.added_sources).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(searchState.calls).toHaveLength(0);
    expect(store.getNode(node.id)?.research).toEqual(result.brief);
    expect(store.listSnapshots()).toHaveLength(1);
    expect(store.listSnapshots()[0]?.actor).toBe("llm_auto_add");
    expect(store.listSnapshots()[0]?.summary).toBe("Research failed: Broken research");
    expect(service.getActiveTargetIds()).toEqual([]);
  });

  test("manual research saves a skipped brief through the title fallback when the plan returns no queries", async () => {
    const node = store.createNode({ title: "Fallback title query", body: "body", x: 0, y: 0 });
    const plan = { should_research: false, reason: "manual override", queries: [] };
    const { llm, calls } = scriptedLlm([JSON.stringify(plan)]);
    const searchState = mappedSearchClient({});
    const previews = previewMap({});
    const service = ResearchService(store, llm, searchState.client, { fetchPreview: previews.fetchPreview });

    const result = await service.researchNode(node.id, { trigger: "manual" });
    expect(result.status).toBe("skipped");
    expect(searchState.calls.map((call) => call.query)).toEqual(["Fallback title query"]);
    expect(result.brief?.queries).toEqual(["Fallback title query"]);
    expect(calls).toHaveLength(1);
  });

  test("passes target themes, linked neighbors, cluster siblings, shared-theme ideas, and linked sources into both prompts", async () => {
    const target = store.createNode({
      title: "Local research over board cards",
      body: "Ground research using related cards already on the board.",
      themes: ["Research", "Systems"],
      x: 0,
      y: 0,
    });
    const linkedNeighbor = store.createNode({
      title: "Linked neighbor idea",
      body: "Neighbor body explains the local-first constraint.",
      themes: ["Constraints"],
      x: 320,
      y: 0,
    });
    const sibling = store.createNode({
      title: "Cluster sibling idea",
      body: "Sibling body about cluster-level layout decisions.",
      themes: ["Research"],
      x: 640,
      y: 0,
    });
    const sharedIdea = store.createNode({
      title: "Shared-theme idea outside cluster",
      body: "Shared body uses the same research theme.",
      themes: ["research", "Other"],
      x: 960,
      y: 0,
    });
    const cluster = store.createCluster({
      title: "Research Context Cluster",
      summary: "Cluster summary about grounded research.",
      node_ids: [target.id, sibling.id],
    });
    store.createEdge({
      from_node_id: target.id,
      to_node_id: linkedNeighbor.id,
      relation: "contradicts",
      reason: "Neighbor reason constrains the query.",
    });
    const linkedUrl = "https://linked.example.com/paper";
    const linkedDescription = "Linked source description excerpt with constraint details.";
    const linkedSource = store.createNode({
      title: "Linked source card",
      body: "Fallback body that must not replace the description.",
      kind: "source",
      source: previewResult(linkedUrl, "Linked source card", {
        description: linkedDescription,
        extracted_text: "Extracted fallback text.",
      }).source,
      x: 1280,
      y: 0,
    });
    store.createEdge({
      from_node_id: linkedSource.id,
      to_node_id: target.id,
      relation: "supports",
      reason: "Direct support.",
    });
    const clusterUrl = "https://cluster.example.com/note";
    const clusterSourceBody = "Cluster source body becomes the excerpt when description is missing.";
    const clusterSource = store.createNode({
      title: "Cluster source card",
      body: clusterSourceBody,
      kind: "source",
      source: previewResult(clusterUrl, "Cluster source card", {
        extracted_text: "Extracted text that should not win over body.",
      }).source,
      cluster_id: cluster.id,
      x: 1600,
      y: 0,
    });

    const candidateUrl = "https://fresh.example.com/guide";
    const plan = {
      should_research: true,
      reason: "technical idea",
      queries: ["grounded research board cards"],
    };
    const synthesis = {
      worth_adding: true,
      summary: "Grounded summary.",
      solutions: [
        {
          title: "Use related context",
          summary: "Feed board context into planning and synthesis.",
          tradeoffs: "",
          citation_urls: [candidateUrl],
        },
      ],
      selected_sources: [{ url: candidateUrl, why_relevant: "Fresh source." }],
    };
    const { llm, calls } = scriptedLlm([JSON.stringify(plan), JSON.stringify(synthesis)]);
    const searchState = mappedSearchClient({
      "grounded research board cards": [
        { title: "Fresh guide", url: candidateUrl, content: "content", engine: "brave" },
      ],
    });
    const previews = previewMap({ [candidateUrl]: previewResult(candidateUrl, "Fresh guide") });
    const service = ResearchService(store, llm, searchState.client, { fetchPreview: previews.fetchPreview });

    const result = await service.researchNode(target.id, { trigger: "manual" });
    expect(result.status).toBe("ready");
    expect(calls).toHaveLength(2);

    const planPrompt = calls[0]!.userPrompt;
    const synthesisPrompt = calls[1]!.userPrompt;
    for (const prompt of [planPrompt, synthesisPrompt]) {
      expect(prompt).toContain(target.title);
      expect(prompt).toContain(target.body);
      expect(prompt).toContain("Themes: Research, Systems");
      expect(prompt).toContain("[contradicts]");
      expect(prompt).toContain(linkedNeighbor.title);
      expect(prompt).toContain(linkedNeighbor.body);
      expect(prompt).toContain("Neighbor reason constrains the query.");
      expect(prompt).toContain(cluster.title);
      expect(prompt).toContain(cluster.summary);
      expect(prompt).toContain(sibling.title);
      expect(prompt).toContain(sibling.body);
      expect(prompt).toContain("Shared-theme idea outside cluster (shared themes: Research)");
      expect(prompt).toContain(sharedIdea.body);
      expect(prompt).not.toContain("Cluster sibling idea (shared themes:");
      expect(prompt).toContain(linkedSource.title);
      expect(prompt).toContain("linked.example.com");
      expect(prompt).toContain(linkedUrl);
      expect(prompt).toContain(linkedDescription);
      expect(prompt).not.toContain("Fallback body that must not replace the description.");
      expect(prompt).toContain(clusterSource.title);
      expect(prompt).toContain("cluster.example.com");
      expect(prompt).toContain(clusterUrl);
      expect(prompt).toContain(clusterSourceBody);
      expect(prompt).not.toContain("Extracted text that should not win over body.");
    }
  });
});

describe("ResearchService.researchNode auto mode and in-flight state", () => {
  let store: MindStore;

  beforeEach(() => {
    store = new MindStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  test("auto skips personal reflections without mutating the node or snapshotting, and auto-adds when should_research is true", async () => {
    const vent = store.createNode({ title: "Feeling tired", body: "Just venting about a long week.", x: 0, y: 0 });
    const skipPlan = { should_research: false, reason: "personal reflection", queries: [] };
    const { llm: skipLlm, calls: skipCalls } = scriptedLlm([JSON.stringify(skipPlan)]);
    const skipSearch = mappedSearchClient({});
    const skipPreviews = previewMap({});
    const skipService = ResearchService(store, skipLlm, skipSearch.client, {
      fetchPreview: skipPreviews.fetchPreview,
    });

    const skipped = await skipService.researchNode(vent.id, { trigger: "auto" });
    expect(skipped).toEqual({ status: "skipped", brief: null, added_sources: [] });
    expect(store.getNode(vent.id)?.research).toBeNull();
    expect(store.listSnapshots()).toEqual([]);
    expect(store.getGraph().nodes).toHaveLength(1);
    expect(skipCalls).toHaveLength(1);
    expect(skipCalls[0]?.tier).toBe("fast");
    expect(skipCalls[0]?.userPrompt).toContain("force_research: false");
    expect(skipSearch.calls).toHaveLength(0);
    expect(skipPreviews.calls).toHaveLength(0);
    expect(skipService.getActiveTargetIds()).toEqual([]);

    const buildIdea = store.createNode({ title: "Build local search", body: "Use SearXNG for research.", x: 500, y: 0 });
    const url = "https://example.com/build";
    const readyPlan = { should_research: true, reason: "build idea", queries: ["local search"] };
    const readySynthesis = {
      worth_adding: true,
      summary: "A concrete approach exists.",
      solutions: [
        {
          title: "Run SearXNG",
          summary: "Aggregate search results and extract readable pages.",
          tradeoffs: "",
          citation_urls: [url],
        },
      ],
      selected_sources: [{ url, why_relevant: "Setup guide." }],
    };
    const { llm: readyLlm, calls: readyCalls } = scriptedLlm([
      JSON.stringify(readyPlan),
      JSON.stringify(readySynthesis),
    ]);
    const readySearch = mappedSearchClient({
      "local search": [{ title: "Build guide", url, content: "content", engine: "brave" }],
    });
    const readyPreviews = previewMap({ [url]: previewResult(url, "Build guide") });
    const readyService = ResearchService(store, readyLlm, readySearch.client, {
      fetchPreview: readyPreviews.fetchPreview,
    });

    const result = await readyService.researchNode(buildIdea.id, { trigger: "auto" });
    expect(result.status).toBe("ready");
    expect(result.brief?.status).toBe("ready");
    expect(result.added_sources).toHaveLength(1);
    expect(store.getNode(buildIdea.id)?.research?.status).toBe("ready");
    expect(store.listSnapshots()).toHaveLength(2);
    expect(readyCalls).toHaveLength(2);
    expect(readyService.getActiveTargetIds()).toEqual([]);
  });

  test("auto transient failures log server-side, clear in-flight, and never write an error brief", async () => {
    const node = store.createNode({ title: "Failing idea", body: "body", x: 0, y: 0 });
    const failingLlm: LlmClient = {
      async chatJson() {
        throw new Error("llm down");
      },
    };
    const searchState = mappedSearchClient({});
    const previews = previewMap({});
    const service = ResearchService(store, failingLlm, searchState.client, {
      fetchPreview: previews.fetchPreview,
    });

    const originalError = console.error;
    let logged = "";
    console.error = (...args: unknown[]) => {
      logged += args.map((item) => String(item)).join(" ");
    };
    try {
      const result = await service.researchNode(node.id, { trigger: "auto" });
      expect(result).toEqual({ status: "skipped", brief: null, added_sources: [] });
      expect(logged).toContain("llm down");
      expect(service.getActiveTargetIds()).toEqual([]);
      expect(store.getNode(node.id)?.research).toBeNull();
      expect(store.listSnapshots()).toEqual([]);
      expect(store.getGraph().nodes.filter((item) => item.kind === "source")).toEqual([]);
    } finally {
      console.error = originalError;
    }
  });

  test("auto skips without mutation when no readable source qualifies", async () => {
    const node = store.createNode({ title: "Auto thin sources", body: "body", x: 0, y: 0 });
    const url = "https://thin.example.com/auto";
    const plan = { should_research: true, reason: "build", queries: ["auto thin"] };
    const { llm } = scriptedLlm([JSON.stringify(plan)]);
    const searchState = mappedSearchClient({
      "auto thin": [{ title: "Thin", url, content: "thin", engine: "brave" }],
    });
    const previews = previewMap({
      [url]: previewResult(url, "Thin", { extracted_text: "short", description: "short" }),
    });
    const service = ResearchService(store, llm, searchState.client, { fetchPreview: previews.fetchPreview });

    const originalError = console.error;
    console.error = () => undefined;
    try {
      const result = await service.researchNode(node.id, { trigger: "auto" });
      expect(result).toEqual({ status: "skipped", brief: null, added_sources: [] });
      expect(store.getNode(node.id)?.research).toBeNull();
      expect(store.listSnapshots()).toEqual([]);
      expect(service.getActiveTargetIds()).toEqual([]);
    } finally {
      console.error = originalError;
    }
  });

  test("scheduleAutoResearch caps at two ideas, skips fallback/source/already-in-flight targets, and marks in-flight synchronously", async () => {
    const idea1 = store.createNode({ title: "Idea 1", body: "body", x: 0, y: 0 });
    const idea2 = store.createNode({ title: "Idea 2", body: "body", x: 320, y: 0 });
    const idea3 = store.createNode({ title: "Idea 3", body: "body", x: 640, y: 0 });
    const source = store.createNode({
      title: "Source",
      body: "source body",
      kind: "source",
      source: previewResult("https://example.com/source-card", "Source card").source,
      x: 960,
      y: 0,
    });
    const capture = store.createCapture({ text: "ideas", source: "web" });
    const ingestResult = {
      capture,
      nodes: [source, idea1, idea2, idea3],
      edges: [],
      proposals: [],
      fallback: false,
    };

    const planFalse = JSON.stringify({ should_research: false, reason: "triage", queries: [] });
    const { llm, calls } = scriptedLlm([planFalse, planFalse, planFalse]);
    const searchState = mappedSearchClient({});
    const previews = previewMap({});
    const service = ResearchService(store, llm, searchState.client, { fetchPreview: previews.fetchPreview });

    const scheduled = service.scheduleAutoResearch(ingestResult);
    expect(scheduled).toEqual([idea1.id, idea2.id]);
    expect(service.getActiveTargetIds()).toEqual([idea1.id, idea2.id]);

    const secondScheduled = service.scheduleAutoResearch(ingestResult);
    expect(secondScheduled).toEqual([idea3.id]);
    expect(service.getActiveTargetIds()).toEqual([idea1.id, idea2.id, idea3.id]);

    await waitForIdle(service);
    expect(calls).toHaveLength(3);
    expect(store.listSnapshots()).toEqual([]);

    expect(service.scheduleAutoResearch({ ...ingestResult, fallback: true })).toEqual([]);
    const unconfiguredService = ResearchService(store, llm, mappedSearchClient({}, false).client, {
      fetchPreview: previews.fetchPreview,
    });
    expect(unconfiguredService.scheduleAutoResearch(ingestResult)).toEqual([]);
    expect(unconfiguredService.getActiveTargetIds()).toEqual([]);
  });

  test("manual calls coalesce onto an already in-flight promise for the same node", async () => {
    const node = store.createNode({ title: "Coalesce idea", body: "body", x: 0, y: 0 });
    const planDeferred = deferred<string>();
    let planCalls = 0;
    const llm: LlmClient = {
      async chatJson() {
        if (planCalls === 0) {
          planCalls += 1;
          return planDeferred.promise;
        }
        return JSON.stringify({ worth_adding: false, summary: "", solutions: [], selected_sources: [] });
      },
    };
    const searchState = mappedSearchClient({});
    const previews = previewMap({});
    const service = ResearchService(store, llm, searchState.client, { fetchPreview: previews.fetchPreview });

    const first = service.researchNode(node.id, { trigger: "manual" });
    const second = service.researchNode(node.id, { trigger: "manual" });
    expect(service.getActiveTargetIds()).toEqual([node.id]);

    planDeferred.resolve(JSON.stringify({ should_research: true, reason: "manual", queries: ["q"] }));
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(planCalls).toBe(1);
    expect(firstResult.status).toBe("skipped");
    expect(firstResult.brief?.summary).toBe("No high-signal readable sources were found for this idea.");
    expect(secondResult.brief?.summary).toBe(firstResult.brief?.summary);
    expect(store.getNode(node.id)?.research?.status).toBe("skipped");
    expect(store.listSnapshots()).toHaveLength(1);
    expect(service.getActiveTargetIds()).toEqual([]);
  });

  test("validation and configuration errors are typed", async () => {
    const idea = store.createNode({ title: "Idea", body: "body", x: 0, y: 0 });
    const archived = store.createNode({ title: "Archived", body: "body", x: 320, y: 0 });
    store.archiveNode(archived.id);
    const source = store.createNode({
      title: "Source",
      body: "source",
      kind: "source",
      source: previewResult("https://example.com/typed-source", "Typed source").source,
      x: 640,
      y: 0,
    });
    const searchState = mappedSearchClient({});
    const previews = previewMap({});
    const configured = ResearchService(store, scriptedLlm(["{}"]).llm, searchState.client, {
      fetchPreview: previews.fetchPreview,
    });

    const missingErr = await failureOf(configured.researchNode("node_missing"));
    expect(missingErr).toBeInstanceOf(ResearchNotFoundError);
    const archivedErr = await failureOf(configured.researchNode(archived.id));
    expect(archivedErr).toBeInstanceOf(ResearchValidationError);
    const sourceErr = await failureOf(configured.researchNode(source.id));
    expect(sourceErr).toBeInstanceOf(ResearchValidationError);

    const unconfigured = ResearchService(store, scriptedLlm(["{}"]).llm, mappedSearchClient({}, false).client, {
      fetchPreview: previews.fetchPreview,
    });
    const configErr = await failureOf(unconfigured.researchNode(idea.id));
    expect(configErr).toBeInstanceOf(ResearchNotConfiguredError);
    expect(configErr.message).toBe("Research is not configured (SEARXNG_URL is not set)");
    const constructedViaNew = new ResearchService(store, scriptedLlm(["{}"]).llm, searchState.client, {
      fetchPreview: previews.fetchPreview,
    });
    expect(constructedViaNew.isConfigured()).toBe(true);
  });
});

describe("ResearchService.researchNode archived mid-flight and researchCluster", () => {
  let store: MindStore;

  beforeEach(() => {
    store = new MindStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  test("aborts cleanly when the target node is archived while fetching previews", async () => {
    const node = store.createNode({ title: "Archive me", body: "body", x: 0, y: 0 });
    const url = "https://example.com/archive-page";
    const plan = { should_research: true, reason: "manual", queries: ["archive"] };
    const synthesis = {
      worth_adding: true,
      summary: "Should never be written.",
      solutions: [],
      selected_sources: [{ url, why_relevant: "Docs" }],
    };
    const { llm } = scriptedLlm([JSON.stringify(plan), JSON.stringify(synthesis)]);
    const searchState = mappedSearchClient({
      archive: [{ title: "Page", url, content: "content", engine: "brave" }],
    });
    let archived = false;
    const fetchPreview: typeof fetchUrlPreview = async (rawUrl: string) => {
      expect(rawUrl).toBe(url);
      if (!archived) {
        archived = true;
        store.archiveNode(node.id);
      }
      return previewResult(url, "Page");
    };
    const service = ResearchService(store, llm, searchState.client, { fetchPreview });

    const result = await service.researchNode(node.id, { trigger: "manual" });
    expect(result).toEqual({ status: "skipped", brief: null, added_sources: [] });
    expect(archived).toBe(true);
    expect(store.getNode(node.id)?.status).toBe("archived");
    expect(store.getNode(node.id)?.research).toBeNull();
    expect(store.getGraph(true).nodes.filter((item) => item.kind === "source")).toEqual([]);
    expect(store.listSnapshots()).toEqual([]);
    expect(service.getActiveTargetIds()).toEqual([]);
  });

  test("researchCluster grounds sources from member ideas, links them to the lead idea, and persists the brief on the cluster", async () => {
    vi.useFakeTimers();
    let lead: MindNode;
    let member: MindNode;
    try {
      setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      lead = store.createNode({
        title: "Lead idea",
        body: "lead body",
        themes: ["Systems", "Research", "Extra", "Fourth"],
        x: 0,
        y: 0,
      });
      setSystemTime(new Date("2026-01-01T00:00:01.000Z"));
      member = store.createNode({ title: "Member idea", body: "member body", x: 350, y: 0 });
    } finally {
      setSystemTime();
      vi.useRealTimers();
    }
    const cluster = store.createCluster({
      title: "Research cluster",
      summary: "How to research a cluster.",
      node_ids: [lead.id, member.id],
    });
    const url = "https://example.com/cluster-source";
    const plan = { should_research: true, reason: "cluster", queries: ["cluster research"] };
    const synthesis = {
      worth_adding: true,
      summary: "Cluster grounded summary.",
      solutions: [
        {
          title: "Cluster approach",
          summary: "Use vetted sources across member ideas.",
          tradeoffs: "",
          citation_urls: [url],
        },
      ],
      selected_sources: [{ url, why_relevant: "High-value source for the cluster." }],
    };
    const { llm, calls } = scriptedLlm([JSON.stringify(plan), JSON.stringify(synthesis)]);
    const searchState = mappedSearchClient({
      "cluster research": [{ title: "Source", url, content: "content", engine: "brave" }],
    });
    const previews = previewMap({ [url]: previewResult(url, "Cluster Source") });
    const service = ResearchService(store, llm, searchState.client, { fetchPreview: previews.fetchPreview });

    const result = await service.researchCluster(cluster.id);
    expect(result.status).toBe("ready");
    const brief = result.brief!;
    expect(brief.status).toBe("ready");
    expect(result.added_sources).toHaveLength(1);
    const source = result.added_sources[0]!;
    expect(source.kind).toBe("source");
    expect(source.cluster_id).toBe(cluster.id);
    expect(source.source?.read).toBe(false);
    expect(source.themes).toEqual(["Systems", "Research", "Extra"]);
    expect(brief.auto_added_source_ids).toEqual([source.id]);
    expect(brief.citations).toHaveLength(1);
    expect(brief.citations[0]?.node_id).toBe(source.id);
    expect(brief.citations[0]?.url).toBe(url);

    const graph = store.getGraph();
    expect(
      graph.edges.some(
        (edge) =>
          edge.from_node_id === source.id &&
          edge.to_node_id === lead.id &&
          edge.relation === "supports" &&
          edge.reason === "High-value source for the cluster." &&
          edge.strength === 3,
      ),
    ).toBe(true);
    assertNoOverlap(graph.nodes);
    expect(store.getCluster(cluster.id)?.research).toEqual(brief);

    const snapshots = store.listSnapshots();
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]?.actor).toBe("llm_auto_add");
    expect(snapshots[0]?.summary).toBe("Researched: Research cluster (+1 sources)");
    expect(snapshots[1]?.summary).toBe("Before research: Research cluster");

    expect(calls[0]?.userPrompt).toContain(cluster.title);
    expect(calls[0]?.userPrompt).toContain(cluster.summary);
    expect(calls[0]?.userPrompt).toContain("Lead idea");
    expect(calls[0]?.userPrompt).toContain("Member idea");
    expect(calls[1]?.userPrompt).toContain(url);
    expect(service.getActiveTargetIds()).toEqual([]);
  });

  test("researchCluster includes member ideas, cross-cluster neighbors, and linked sources in both prompts", async () => {
    const lead = store.createNode({
      title: "Cluster lead idea",
      body: "Lead member body about deployment pipeline.",
      themes: ["Infrastructure", "Automation"],
      x: 0,
      y: 0,
    });
    const member = store.createNode({
      title: "Second member idea",
      body: "Member body about rollout constraints.",
      themes: ["Safety"],
      x: 350,
      y: 0,
    });
    const cluster = store.createCluster({
      title: "Deployment cluster",
      summary: "Cluster summary covering deployment constraints.",
      node_ids: [lead.id, member.id],
    });
    const crossNeighbor = store.createNode({
      title: "Cross-cluster neighbor idea",
      body: "Neighbor body from another cluster that constrains deployment.",
      themes: ["Infrastructure"],
      x: 700,
      y: 0,
    });
    store.createEdge({
      from_node_id: crossNeighbor.id,
      to_node_id: member.id,
      relation: "combines_with",
      reason: "Cross-cluster reason linking rollout constraints.",
    });
    const clusterUrl = "https://cluster-linked.example.com/runbook";
    const clusterSourceDescription = "Cluster runbook description excerpt.";
    const clusterSource = store.createNode({
      title: "Cluster runbook source",
      body: "Runbook body fallback.",
      kind: "source",
      source: previewResult(clusterUrl, "Cluster runbook source", {
        description: clusterSourceDescription,
      }).source,
      cluster_id: cluster.id,
      x: 900,
      y: 0,
    });
    const memberSourceUrl = "https://member-linked.example.com/notes";
    const memberSourceBody = "Member linked source body about rollout.";
    const memberSource = store.createNode({
      title: "Member-linked source card",
      body: memberSourceBody,
      kind: "source",
      source: previewResult(memberSourceUrl, "Member-linked source card", {
        extracted_text: "Extracted rollout notes that should lose to body.",
      }).source,
      x: 1100,
      y: 0,
    });
    store.createEdge({
      from_node_id: memberSource.id,
      to_node_id: lead.id,
      relation: "supports",
      reason: "Member source supports lead.",
    });

    const candidateUrl = "https://fresh-cluster.example.com/guide";
    const plan = {
      should_research: true,
      reason: "cluster",
      queries: ["cluster deployment research"],
    };
    const synthesis = {
      worth_adding: true,
      summary: "Cluster grounded summary.",
      solutions: [
        {
          title: "Cluster approach",
          summary: "Use vetted sources across member ideas.",
          tradeoffs: "",
          citation_urls: [candidateUrl],
        },
      ],
      selected_sources: [{ url: candidateUrl, why_relevant: "Fresh cluster source." }],
    };
    const { llm, calls } = scriptedLlm([JSON.stringify(plan), JSON.stringify(synthesis)]);
    const searchState = mappedSearchClient({
      "cluster deployment research": [
        { title: "Fresh", url: candidateUrl, content: "content", engine: "brave" },
      ],
    });
    const previews = previewMap({ [candidateUrl]: previewResult(candidateUrl, "Fresh cluster guide") });
    const service = ResearchService(store, llm, searchState.client, { fetchPreview: previews.fetchPreview });

    const result = await service.researchCluster(cluster.id);
    expect(result.status).toBe("ready");
    expect(calls).toHaveLength(2);

    const planPrompt = calls[0]!.userPrompt;
    const synthesisPrompt = calls[1]!.userPrompt;
    for (const prompt of [planPrompt, synthesisPrompt]) {
      expect(prompt).toContain(cluster.title);
      expect(prompt).toContain(cluster.summary);
      expect(prompt).toContain(lead.title);
      expect(prompt).toContain(lead.body);
      expect(prompt).toContain("Infrastructure, Automation");
      expect(prompt).toContain(member.title);
      expect(prompt).toContain(member.body);
      expect(prompt).toContain("Safety");
      expect(prompt).toContain("[combines_with]");
      expect(prompt).toContain(crossNeighbor.title);
      expect(prompt).toContain(crossNeighbor.body);
      expect(prompt).toContain("Cross-cluster reason linking rollout constraints.");
      expect(prompt).toContain(clusterSource.title);
      expect(prompt).toContain("cluster-linked.example.com");
      expect(prompt).toContain(clusterUrl);
      expect(prompt).toContain(clusterSourceDescription);
      expect(prompt).toContain(memberSource.title);
      expect(prompt).toContain("member-linked.example.com");
      expect(prompt).toContain(memberSourceUrl);
      expect(prompt).toContain(memberSourceBody);
      expect(prompt).not.toContain("Extracted rollout notes that should lose to body.");
    }
  });

  test("researchCluster aborts cleanly when the cluster is archived while fetching previews", async () => {
    const lead = store.createNode({ title: "Lead", body: "lead body", x: 0, y: 0 });
    const cluster = store.createCluster({ title: "Archived mid-flight cluster", node_ids: [lead.id] });
    const url = "https://example.com/cluster-midflight";
    const plan = { should_research: true, reason: "manual", queries: ["cluster archive"] };
    const synthesis = {
      worth_adding: true,
      summary: "Should never be persisted.",
      solutions: [],
      selected_sources: [{ url, why_relevant: "Docs" }],
    };
    const { llm } = scriptedLlm([JSON.stringify(plan), JSON.stringify(synthesis)]);
    const searchState = mappedSearchClient({
      "cluster archive": [{ title: "Page", url, content: "content", engine: "brave" }],
    });
    let archived = false;
    const fetchPreview: typeof fetchUrlPreview = async () => {
      if (!archived) {
        archived = true;
        store.archiveCluster(cluster.id);
      }
      return previewResult(url, "Page");
    };
    const service = ResearchService(store, llm, searchState.client, { fetchPreview });

    const result = await service.researchCluster(cluster.id);
    expect(result).toEqual({ status: "skipped", brief: null, added_sources: [] });
    expect(archived).toBe(true);
    expect(store.getCluster(cluster.id)?.status).toBe("archived");
    expect(store.getCluster(cluster.id)?.research).toBeNull();
    expect(store.getGraph(true).nodes.filter((node) => node.kind === "source")).toEqual([]);
    expect(store.listSnapshots()).toEqual([]);
    expect(service.getActiveTargetIds()).toEqual([]);
  });

  test("researchCluster supports skipped/error feedback and validates archived or missing clusters", async () => {
    const lead = store.createNode({ title: "Lead", body: "lead body", x: 0, y: 0 });
    const cluster = store.createCluster({ title: "Closing cluster", node_ids: [lead.id] });
    const plan = { should_research: true, reason: "manual", queries: ["cluster"] };
    const { llm } = scriptedLlm([JSON.stringify(plan)]);
    const searchState = mappedSearchClient({});
    const previews = previewMap({});
    const service = ResearchService(store, llm, searchState.client, { fetchPreview: previews.fetchPreview });

    const skipped = await service.researchCluster(cluster.id);
    expect(skipped.status).toBe("skipped");
    expect(skipped.brief?.status).toBe("skipped");
    expect(skipped.brief?.summary).toBe("No high-signal readable sources were found for this idea.");
    expect(store.getCluster(cluster.id)?.research?.status).toBe("skipped");

    const failingService = ResearchService(
      store,
      {
        async chatJson() {
          throw new Error("cluster plan failed");
        },
      },
      mappedSearchClient({}).client,
      { fetchPreview: previews.fetchPreview },
    );
    const errored = await failingService.researchCluster(cluster.id);
    expect(errored.status).toBe("error");
    expect(errored.brief?.status).toBe("error");
    expect(errored.brief?.error).toBe("cluster plan failed");
    expect(store.getCluster(cluster.id)?.research?.status).toBe("error");

    store.archiveCluster(cluster.id);
    const archivedService = ResearchService(store, llm, searchState.client, { fetchPreview: previews.fetchPreview });
    const archivedErr = await failureOf(archivedService.researchCluster(cluster.id));
    expect(archivedErr).toBeInstanceOf(ResearchValidationError);
    const missingErr = await failureOf(archivedService.researchCluster("clu_missing"));
    expect(missingErr).toBeInstanceOf(ResearchNotFoundError);
  });
});
