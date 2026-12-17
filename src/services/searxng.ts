import { normalizeUrl } from "./url-preview";

export interface SearchResult {
  title: string;
  url: string;
  content: string;
  engine: string;
}

export interface SearchClient {
  isConfigured(): boolean;
  search(query: string, opts?: { maxResults?: number }): Promise<SearchResult[]>;
}

interface SearxngResultRecord {
  url?: unknown;
  title?: unknown;
  content?: unknown;
  engine?: unknown;
}

interface SearxngResponse {
  results?: unknown;
}

export interface SearxngClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface SearxngClient extends SearchClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;
}

class SearxngClientImpl implements SearxngClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  private readonly customFetchFn?: typeof fetch;

  constructor(options?: SearxngClientOptions) {
    this.baseUrl = (options?.baseUrl ?? process.env.SEARXNG_URL ?? "").trim().replace(/\/+$/, "");
    this.timeoutMs = options?.timeoutMs ?? 12000;
    this.customFetchFn = options?.fetchFn;
  }

  isConfigured(): boolean {
    return this.baseUrl.length > 0;
  }

  async search(query: string, opts?: { maxResults?: number }): Promise<SearchResult[]> {
    if (!this.isConfigured()) {
      throw new Error("SearXNG is not configured (SEARXNG_URL is not set)");
    }

    const fetchFn = this.customFetchFn ?? fetch;
    const url = `${this.baseUrl}/search?q=${encodeURIComponent(query)}&format=json&language=en`;
    const response = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`SearXNG request failed (${response.status}): ${detail.slice(0, 300)}`);
    }

    const data: unknown = await response.json();
    if (typeof data !== "object" || data === null || Array.isArray(data)) return [];
    const rawResults = (data as SearxngResponse).results;
    if (!Array.isArray(rawResults)) return [];

    const maxResults = Math.max(0, opts?.maxResults ?? 6);
    if (maxResults === 0) return [];

    const seen = new Set<string>();
    const results: SearchResult[] = [];
    for (const raw of rawResults) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
      const record = raw as SearxngResultRecord;
      if (typeof record.url !== "string" || record.url.trim().length === 0) continue;

      let normalized: string;
      try {
        normalized = normalizeUrl(record.url);
      } catch {
        continue;
      }

      if (seen.has(normalized)) continue;
      seen.add(normalized);

      results.push({
        title: typeof record.title === "string" ? record.title : "",
        url: normalized,
        content: typeof record.content === "string" ? record.content : "",
        engine: typeof record.engine === "string" ? record.engine : "",
      });
      if (results.length >= maxResults) break;
    }

    return results;
  }
}

function createSearxngClient(options?: SearxngClientOptions): SearxngClient {
  return new SearxngClientImpl(options);
}

// Supports both `new SearxngClient(...)` and `SearxngClient(...)` call styles.
export const SearxngClient = createSearxngClient as unknown as {
  new (options?: SearxngClientOptions): SearxngClient;
  (options?: SearxngClientOptions): SearxngClient;
};
