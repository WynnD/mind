import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import type { SourceMeta } from "../db/types";

const FETCH_TIMEOUT_MS = 12000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 30000;
const MAX_REDIRECTS = 5;
export const DEFAULT_USER_AGENT = "mind-bot/1.0 (+https://github.com/WynnD/mind)";
const USER_AGENT = process.env.MIND_USER_AGENT?.trim() || DEFAULT_USER_AGENT;

export class InvalidUrlError extends Error {
  constructor(message = "Invalid URL") {
    super(message);
    this.name = "InvalidUrlError";
  }
}

export class SsrfBlockedError extends Error {
  constructor(message = "Blocked non-public URL") {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

export type LookupEntry = { address: string; family?: number };
export type LookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<LookupEntry[] | string[] | LookupEntry | string>;

function normalizeIpLiteral(ip: string): string {
  let value = ip.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  const zone = value.indexOf("%");
  if (zone >= 0) value = value.slice(0, zone);
  return value;
}

function ipv4IsPublic(ip: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!match) return false;
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((octet) => octet > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8
  if (a === 127) return false; // 127.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12
  if (a === 192 && b === 168) return false; // 192.168.0.0/16
  if (a >= 224) return false; // multicast/reserved
  return true;
}

function expandIpv6(ip: string): number[] | null {
  let value = ip;
  try {
    // Dotted tail (e.g. ::ffff:127.0.0.1) folds into two hex groups first.
    if (value.includes(".")) {
      const lastColon = value.lastIndexOf(":");
      if (lastColon < 0) return null;
      const dotted = value.slice(lastColon + 1);
      const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(dotted);
      if (!match) return null;
      const octets = match.slice(1).map((part) => Number(part));
      if (octets.some((octet) => octet > 255)) return null;
      const high = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0);
      const low = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0);
      const head = value.slice(0, lastColon);
      value = `${head}:${high.toString(16)}:${low.toString(16)}`;
    }

    const halves = value.split("::");
    if (halves.length > 2) return null;
    const left = halves[0]?.length ? halves[0].split(":") : [];
    const right = halves.length === 2 ? (halves[1]?.length ? halves[1].split(":") : []) : [];
    let groups: string[];
    if (halves.length === 2) {
      const missing = 8 - left.length - right.length;
      if (missing < 1) return null;
      groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
    } else {
      groups = left;
    }
    if (groups.length !== 8) return null;
    const parsed: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
      parsed.push(Number.parseInt(group, 16));
    }
    return parsed;
  } catch {
    return null;
  }
}

function ipv6IsPublic(groups: number[]): boolean {
  // Reject unspecified (::), loopback (::1), and deprecated IPv4-compatible ::/96 addresses.
  if (groups.slice(0, 6).every((group) => group === 0)) {
    if (groups.every((group) => group === 0)) return false;
    if (groups[6] === 0 && groups[7] === 1) return false;
    // ::a.b.c.d form embeds an IPv4 address in the last 32 bits; treat it like the mapped case.
    const embedded = `${(groups[6] ?? 0) >> 8}.${(groups[6] ?? 0) & 0xff}.${(groups[7] ?? 0) >> 8}.${(groups[7] ?? 0) & 0xff}`;
    return ipv4IsPublic(embedded);
  }
  // IPv4-mapped ::ffff:0:0/96.
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const embedded = `${(groups[6] ?? 0) >> 8}.${(groups[6] ?? 0) & 0xff}.${(groups[7] ?? 0) >> 8}.${(groups[7] ?? 0) & 0xff}`;
    return ipv4IsPublic(embedded);
  }
  const first = groups[0] ?? 0;
  // fc00::/7 unique-local
  if ((first & 0xfe00) === 0xfc00) return false;
  // fe80::/10 link-local
  if ((first & 0xffc0) === 0xfe80) return false;
  // ff00::/8 multicast
  if ((first & 0xff00) === 0xff00) return false;
  return true;
}

/** Returns true only for globally routable unicast IPv4/IPv6 literals. */
export function isPublicIp(ip: string): boolean {
  const normalized = normalizeIpLiteral(ip);
  const family = isIP(normalized);
  if (family === 4) return ipv4IsPublic(normalized);
  if (family === 6) {
    const groups = expandIpv6(normalized);
    return groups !== null && ipv6IsPublic(groups);
  }
  return false;
}

async function resolveAddresses(hostname: string, lookupFn?: LookupFn): Promise<string[]> {
  const results = lookupFn
    ? await lookupFn(hostname, { all: true })
    : await dnsLookup(hostname, { all: true });
  const entries = Array.isArray(results) ? results : [results];
  return entries.map((entry) => (typeof entry === "string" ? entry : entry.address));
}

/**
 * Parses a URL, requires http/https, and rejects localhost/.local/.internal names plus any host
 * whose resolved A/AAAA records include a non-public address. Every redirect hop must call this too.
 */
export async function assertSafeUrl(rawUrl: string, lookupFn?: LookupFn): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new InvalidUrlError("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new InvalidUrlError("URL must use http or https");
  }

  const bareHost = normalizeIpLiteral(url.hostname).replace(/\.$/, "");
  if (bareHost.length === 0) throw new InvalidUrlError("URL must include a hostname");

  const ipFamily = isIP(bareHost);
  if (ipFamily !== 0) {
    if (!isPublicIp(bareHost)) throw new SsrfBlockedError("Blocked non-public URL");
    return url;
  }

  const hostLower = bareHost.toLowerCase();
  if (
    hostLower === "localhost" ||
    hostLower.endsWith(".localhost") ||
    hostLower.endsWith(".local") ||
    hostLower.endsWith(".internal")
  ) {
    throw new SsrfBlockedError("Blocked non-public URL");
  }

  const addresses = await resolveAddresses(hostLower, lookupFn);
  if (addresses.length === 0 || addresses.some((address) => !isPublicIp(address))) {
    throw new SsrfBlockedError("Blocked non-public URL");
  }
  return url;
}

/** Validates http/https, trims whitespace, drops hash fragments, and strips default ports. */
export function normalizeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) throw new InvalidUrlError("URL is empty");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new InvalidUrlError("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new InvalidUrlError("URL must use http or https");
  }
  url.hash = "";
  return url.toString();
}

/**
 * Detects a pasted URL when the trimmed input is a bare http(s) URL or starts with one followed by
 * a short note. URLs mentioned inside ordinary prose stay normal captures.
 */
export function extractUrlFromInput(text: string): { url: string; note: string } | null {
  const trimmed = text.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  const match = /^(\S+)([\s\S]*)$/.exec(trimmed);
  const token = match?.[1];
  if (!token) return null;
  let normalized: string;
  try {
    normalized = normalizeUrl(token);
  } catch {
    return null;
  }
  const note = (match?.[2] ?? "").trim();
  return { url: normalized, note };
}

function isYoutubeUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (host === "youtu.be") {
    return url.pathname.length > 1;
  }
  if (host !== "youtube.com" && host !== "m.youtube.com") return false;
  if (url.pathname === "/watch" && url.searchParams.has("v")) return true;
  return /^\/shorts\//.test(url.pathname);
}

function isHttpUrlString(value: string): string | null {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function resolveAssetUrl(raw: string | null, baseUrl: URL): string | null {
  if (!raw) return null;
  try {
    const resolved = new URL(raw.trim(), baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

async function readTextCapped(response: Response, maxBytes: number): Promise<string> {
  const body = response.body;
  if (!body) {
    const text = await response.text();
    return text.slice(0, maxBytes);
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      const remaining = maxBytes - total;
      const chunk = value.length > remaining ? value.subarray(0, remaining) : value;
      chunks.push(chunk);
      total += chunk.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const decoder = new TextDecoder();
  let text = "";
  for (const chunk of chunks) text += decoder.decode(chunk, { stream: true });
  text += decoder.decode();
  return text;
}

interface SafeFetchResult {
  response: Response;
  finalUrl: URL;
  text: string;
}

async function safeFetchText(
  startUrl: URL,
  fetchFn: typeof fetch,
  lookupFn: LookupFn | undefined,
): Promise<SafeFetchResult> {
  let currentUrl = startUrl;
  let redirects = 0;

  while (true) {
    const response = await fetchFn(currentUrl.toString(), {
      method: "GET",
      redirect: "manual",
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error(`Redirect ${response.status} without Location`);
      if (redirects >= MAX_REDIRECTS) throw new Error("Too many redirects");
      redirects += 1;
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new InvalidUrlError("Invalid redirect URL");
      }
      currentUrl = await assertSafeUrl(nextUrl.toString(), lookupFn);
      continue;
    }

    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await readTextCapped(response, MAX_RESPONSE_BYTES);
    return { response, finalUrl: currentUrl, text };
  }
}

function metaMap(document: Document): Map<string, string> {
  const map = new Map<string, string>();
  for (const element of document.querySelectorAll("meta")) {
    const key = (element.getAttribute("property") ?? element.getAttribute("name") ?? "").trim().toLowerCase();
    const content = element.getAttribute("content");
    if (key.length === 0 || content === null) continue;
    if (!map.has(key)) map.set(key, content.trim());
  }
  return map;
}

function firstMeta(meta: Map<string, string>, keys: string[]): string | null {
  for (const key of keys) {
    const value = meta.get(key);
    if (value && value.length > 0) return value;
  }
  return null;
}

function faviconHref(document: Document): string | null {
  for (const link of document.querySelectorAll("link")) {
    const rel = (link.getAttribute("rel") ?? "").trim().toLowerCase().split(/\s+/);
    if (rel.includes("icon") || rel.includes("shortcut")) {
      const href = link.getAttribute("href");
      if (href && href.trim().length > 0) return href.trim();
    }
  }
  return null;
}

async function fetchYoutubeOEmbed(
  videoUrl: URL,
  fetchFn: typeof fetch,
  lookupFn: LookupFn | undefined,
): Promise<{ title?: string; author_name?: string; thumbnail_url?: string } | null> {
  const oembedUrl = new URL("https://www.youtube.com/oembed");
  oembedUrl.searchParams.set("url", videoUrl.toString());
  oembedUrl.searchParams.set("format", "json");
  try {
    await assertSafeUrl(oembedUrl.toString(), lookupFn);
    const result = await safeFetchText(oembedUrl, fetchFn, lookupFn);
    const parsed: unknown = JSON.parse(result.text);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record.title === "string" ? { title: record.title } : {}),
      ...(typeof record.author_name === "string" ? { author_name: record.author_name } : {}),
      ...(typeof record.thumbnail_url === "string" ? { thumbnail_url: record.thumbnail_url } : {}),
    };
  } catch {
    return null;
  }
}

export interface FetchUrlPreviewDeps {
  fetchFn?: typeof fetch;
  lookupFn?: LookupFn;
}

export interface UrlPreviewResult {
  title: string;
  source: SourceMeta;
}

function fallbackPreview(normalizedUrl: string, domain: string, message: string): UrlPreviewResult {
  return {
    title: domain,
    source: {
      url: normalizedUrl,
      domain,
      site_name: null,
      description: null,
      image_url: null,
      favicon_url: null,
      extracted_text: null,
      fetched_at: new Date().toISOString(),
      fetch_error: message,
    },
  };
}

/**
 * Safely fetches a URL, extracts preview metadata (OpenGraph/Twitter/YouTube oEmbed) and readable
 * article text via Readability. Invalid formats and SSRF blocks throw; other failures fall back.
 */
export async function fetchUrlPreview(rawUrl: string, deps?: FetchUrlPreviewDeps): Promise<UrlPreviewResult> {
  const normalized = normalizeUrl(rawUrl);
  const parsedInput = new URL(normalized);
  const domain = parsedInput.hostname;

  const fetchFn = deps?.fetchFn ?? fetch;
  const lookupFn = deps?.lookupFn;

  try {
    await assertSafeUrl(normalized, lookupFn);
  } catch (err) {
    if (err instanceof InvalidUrlError || err instanceof SsrfBlockedError) throw err;
    return fallbackPreview(normalized, domain, err instanceof Error ? err.message : String(err));
  }

  try {
    const fetched = await safeFetchText(parsedInput, fetchFn, lookupFn);
    const finalUrl = fetched.finalUrl;
    const html = fetched.text;

    const { document } = parseHTML(html);
    const meta = metaMap(document);

    const metaTitle = firstMeta(meta, ["og:title", "twitter:title"]);
    const titleElement = document.querySelector("title")?.textContent?.trim() ?? "";
    let title = metaTitle ?? (titleElement.length > 0 ? titleElement : domain);

    const description = firstMeta(meta, ["og:description", "twitter:description", "description"]);
    let siteName = firstMeta(meta, ["og:site_name"]);
    const imageRaw = firstMeta(meta, ["og:image", "twitter:image"]);
    let imageUrl = resolveAssetUrl(imageRaw, finalUrl);
    const faviconRaw = faviconHref(document);
    const faviconUrl = resolveAssetUrl(faviconRaw, finalUrl) ?? `${finalUrl.origin}/favicon.ico`;

    let extractedText: string | null = null;
    try {
      const article = new Readability(document).parse();
      const rawText = article?.textContent?.trim() ?? "";
      const collapsed = rawText.replace(/\s+/g, " ").trim();
      extractedText = collapsed.length > 0 ? collapsed.slice(0, MAX_EXTRACTED_CHARS) : null;
    } catch {
      extractedText = null;
    }

    let resolvedDescription = description;
    if (isYoutubeUrl(finalUrl) || isYoutubeUrl(parsedInput)) {
      const oembed = await fetchYoutubeOEmbed(parsedInput, fetchFn, lookupFn);
      if (oembed) {
        if (oembed.title && oembed.title.trim().length > 0) title = oembed.title.trim();
        const thumbnail = oembed.thumbnail_url ? isHttpUrlString(oembed.thumbnail_url) : null;
        if (thumbnail) imageUrl = thumbnail;
        if (!siteName) {
          // YouTube oEmbed is the authoritative site identity for video URLs.
        }
        if (!resolvedDescription && oembed.author_name && oembed.author_name.trim().length > 0) {
          resolvedDescription = `By ${oembed.author_name.trim()}`;
        }
      }
      // YouTube pages have little readable article text; prefer the description if present.
      if (!siteName) siteName = "YouTube";
    }

    const source: SourceMeta = {
      url: normalized,
      domain,
      site_name: siteName,
      description: resolvedDescription,
      image_url: imageUrl,
      favicon_url: faviconUrl,
      extracted_text: extractedText,
      fetched_at: new Date().toISOString(),
      fetch_error: null,
    };
    return { title: title.slice(0, 200), source };
  } catch (err) {
    if (err instanceof InvalidUrlError || err instanceof SsrfBlockedError) throw err;
    return fallbackPreview(normalized, domain, err instanceof Error ? err.message : String(err));
  }
}
