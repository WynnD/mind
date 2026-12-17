import { describe, expect, test } from "bun:test";
import {
  assertSafeUrl,
  extractUrlFromInput,
  fetchUrlPreview,
  InvalidUrlError,
  isPublicIp,
  normalizeUrl,
  SsrfBlockedError,
  type LookupFn,
} from "../src/services/url-preview";

const publicLookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

function mockFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response>,
): typeof fetch {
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

describe("SSRF protection", () => {
  test("isPublicIp rejects loopback, private, link-local, CGNAT, zero, multicast, and reserved ranges", () => {
    for (const ip of [
      "127.0.0.1",
      "192.168.1.10",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.255",
      "169.254.169.254",
      "100.64.0.1",
      "100.127.255.255",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
    ]) {
      expect(isPublicIp(ip)).toBe(false);
    }
    expect(isPublicIp("93.184.216.34")).toBe(true);
    expect(isPublicIp("8.8.8.8")).toBe(true);
    expect(isPublicIp("172.32.0.1")).toBe(true);
  });

  test("isPublicIp rejects IPv6 loopback, unspecified, unique-local, link-local, multicast, and mapped private", () => {
    for (const ip of [
      "::1",
      "::",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:192.168.0.1",
      "::ffff:10.0.0.1",
    ]) {
      expect(isPublicIp(ip)).toBe(false);
    }
    expect(isPublicIp("2606:4700:4700::1111")).toBe(true);
    expect(isPublicIp("::ffff:93.184.216.34")).toBe(true);
  });

  test("assertSafeUrl blocks private literals, localhost, .local/.internal, file URLs, and private DNS answers", async () => {
    const blocked = [
      "http://127.0.0.1/",
      "http://192.168.1.10/",
      "http://10.0.0.1/",
      "http://172.16.0.1/",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]/",
      "http://[fc00::1]/",
      "http://localhost:3000/",
      "http://printer.local/",
      "http://metadata.internal/",
    ];
    for (const url of blocked) {
      const err = await failureOf(assertSafeUrl(url, publicLookup));
      expect(err).toBeInstanceOf(SsrfBlockedError);
      expect(err.message).toBe("Blocked non-public URL");
    }

    const fileErr = await failureOf(assertSafeUrl("file:///etc/passwd", publicLookup));
    expect(fileErr).toBeInstanceOf(InvalidUrlError);

    const privateDns = await failureOf(
      assertSafeUrl("https://evil.example/path", async () => [{ address: "127.0.0.1", family: 4 }]),
    );
    expect(privateDns).toBeInstanceOf(SsrfBlockedError);

    const mixedDns = await failureOf(
      assertSafeUrl("https://evil.example/path", async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ]),
    );
    expect(mixedDns).toBeInstanceOf(SsrfBlockedError);

    const safe = await assertSafeUrl("https://example.com/path", publicLookup);
    expect(safe.hostname).toBe("example.com");
  });

  test("normalizeUrl trims whitespace, drops fragments, strips default ports, and rejects non-http schemes", () => {
    expect(normalizeUrl("  HTTPS://Example.com:443/Path#section  ")).toBe("https://example.com/Path");
    expect(normalizeUrl("http://example.com:80")).toBe("http://example.com/");
    expect(() => normalizeUrl("javascript:alert(1)")).toThrow(InvalidUrlError);
    expect(() => normalizeUrl("ftp://example.com")).toThrow(InvalidUrlError);
  });

  test("extractUrlFromInput only triggers on bare URLs or inputs starting with a URL plus note", () => {
    expect(extractUrlFromInput("https://example.com/a#frag")).toEqual({
      url: "https://example.com/a",
      note: "",
    });
    expect(extractUrlFromInput("https://example.com/a please read this")).toEqual({
      url: "https://example.com/a",
      note: "please read this",
    });
    expect(extractUrlFromInput("  http://example.com/b\nmy note")).toEqual({
      url: "http://example.com/b",
      note: "my note",
    });
    expect(extractUrlFromInput("I read https://example.com/a today")).toBeNull();
    expect(extractUrlFromInput("not a url")).toBeNull();
    expect(extractUrlFromInput("ftp://example.com/a")).toBeNull();
  });
});

describe("fetchUrlPreview", () => {
  test("extracts OpenGraph metadata, favicon, and readable text with mocked fetch and public DNS", async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Fallback Title</title>
          <meta property="og:title" content="Deep Work Notes">
          <meta property="og:description" content="Notes on focused work.">
          <meta property="og:image" content="/images/cover.png">
          <meta property="og:site_name" content="Example Journal">
          <link rel="icon" href="/favicon.png">
        </head>
        <body>
          <article>
            <h1>Deep Work Notes</h1>
            <p>${"Focused work builds durable understanding through deliberate practice. ".repeat(15)}</p>
            <p>Second paragraph about capture and organization.</p>
          </article>
        </body>
      </html>`;
    const calls: string[] = [];
    const fetchFn = mockFetch(async (url) => {
      calls.push(url);
      return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    });

    const result = await fetchUrlPreview("https://example.com/article", { fetchFn, lookupFn: publicLookup });
    expect(result.title).toBe("Deep Work Notes");
    expect(result.source).toMatchObject({
      url: "https://example.com/article",
      domain: "example.com",
      site_name: "Example Journal",
      description: "Notes on focused work.",
      image_url: "https://example.com/images/cover.png",
      favicon_url: "https://example.com/favicon.png",
      fetch_error: null,
    });
    expect(result.source.extracted_text).toContain("Focused work builds durable understanding");
    expect(result.source.extracted_text).toContain("Second paragraph about capture");
    expect(typeof result.source.fetched_at).toBe("string");
    expect(calls).toEqual(["https://example.com/article"]);
  });

  test("follows redirects safely and resolves relative assets against the final URL", async () => {
    const calls: string[] = [];
    const fetchFn = mockFetch(async (url) => {
      calls.push(url);
      if (url === "https://example.com/start") {
        return new Response(null, { status: 302, headers: { location: "/final/page" } });
      }
      return new Response(
        `<html><head><meta property="og:title" content="Final"><meta property="og:image" content="pic.png"><link rel="shortcut icon" href="icon.png"></head><body><article><p>Readable text here.</p></article></body></html>`,
        { status: 200 },
      );
    });

    const result = await fetchUrlPreview("https://example.com/start", { fetchFn, lookupFn: publicLookup });
    expect(calls).toEqual(["https://example.com/start", "https://example.com/final/page"]);
    expect(result.source.url).toBe("https://example.com/start");
    expect(result.source.image_url).toBe("https://example.com/final/pic.png");
    expect(result.source.favicon_url).toBe("https://example.com/final/icon.png");
  });

  test("rejects javascript: and data: og:image values and falls back favicon to origin", async () => {
    const fetchFn = mockFetch(async () =>
      new Response(
        `<html><head><meta property="og:title" content="Bad assets"><meta property="og:image" content="javascript:alert(1)"><meta name="twitter:image" content="data:image/png;base64,AAAA"><link rel="icon" href="data:image/svg+xml,<svg></svg>"></head><body><article><p>Still readable.</p></article></body></html>`,
        { status: 200 },
      ),
    );
    const result = await fetchUrlPreview("https://example.org/page", { fetchFn, lookupFn: publicLookup });
    expect(result.title).toBe("Bad assets");
    expect(result.source.image_url).toBeNull();
    expect(result.source.favicon_url).toBe("https://example.org/favicon.ico");
  });

  test("blocks redirects to private IP addresses", async () => {
    const fetchFn = mockFetch(async () =>
      new Response(null, { status: 301, headers: { location: "http://127.0.0.1/secret" } }),
    );
    const err = await failureOf(fetchUrlPreview("https://example.com/go", { fetchFn, lookupFn: publicLookup }));
    expect(err).toBeInstanceOf(SsrfBlockedError);
    expect(err.message).toBe("Blocked non-public URL");
  });

  test("uses YouTube oEmbed for reliable title and thumbnail when mocked", async () => {
    const calls: string[] = [];
    const fetchFn = mockFetch(async (url) => {
      calls.push(url);
      if (url.startsWith("https://www.youtube.com/oembed")) {
        return Response.json({
          title: "How Systems Think",
          author_name: "Channel Name",
          thumbnail_url: "https://i.ytimg.com/vi/abc123/hqdefault.jpg",
        });
      }
      return new Response(
        "<html><head><title>YouTube</title></head><body><article><p>Video description text.</p></article></body></html>",
        { status: 200 },
      );
    });

    const result = await fetchUrlPreview("https://youtu.be/abc123", { fetchFn, lookupFn: publicLookup });
    expect(result.title).toBe("How Systems Think");
    expect(result.source.image_url).toBe("https://i.ytimg.com/vi/abc123/hqdefault.jpg");
    expect(result.source.site_name).toBe("YouTube");
    expect(result.source.description).toBe("By Channel Name");
    expect(calls.some((url) => url.startsWith("https://www.youtube.com/oembed"))).toBe(true);
  });

  test("falls back gracefully on HTTP errors and network failures without throwing", async () => {
    const httpFailFetch = mockFetch(async () => new Response("upstream exploded", { status: 500 }));
    const httpResult = await fetchUrlPreview("https://example.com/broken", {
      fetchFn: httpFailFetch,
      lookupFn: publicLookup,
    });
    expect(httpResult.title).toBe("example.com");
    expect(httpResult.source.url).toBe("https://example.com/broken");
    expect(httpResult.source.domain).toBe("example.com");
    expect(httpResult.source.extracted_text).toBeNull();
    expect(httpResult.source.image_url).toBeNull();
    expect(httpResult.source.fetch_error).toContain("500");

    const networkFailFetch = mockFetch(async () => {
      throw new Error("socket hang up");
    });
    const networkResult = await fetchUrlPreview("https://example.com/down", {
      fetchFn: networkFailFetch,
      lookupFn: publicLookup,
    });
    expect(networkResult.title).toBe("example.com");
    expect(networkResult.source.fetch_error).toContain("socket hang up");
    expect(networkResult.source.fetched_at).toBeTruthy();
  });

  test("throws InvalidUrlError for non-http URLs and SsrfBlockedError for private hosts", async () => {
    const fetchFn = mockFetch(async () => new Response("never", { status: 200 }));
    const badScheme = await failureOf(fetchUrlPreview("ftp://example.com/file", { fetchFn, lookupFn: publicLookup }));
    expect(badScheme).toBeInstanceOf(InvalidUrlError);

    const blocked = await failureOf(fetchUrlPreview("http://192.168.1.10/admin", { fetchFn, lookupFn: publicLookup }));
    expect(blocked).toBeInstanceOf(SsrfBlockedError);
    expect(blocked.message).toBe("Blocked non-public URL");
  });
});
