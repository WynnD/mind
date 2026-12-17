import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MindStore } from "../src/db/store";
import type { LlmClient } from "../src/llm/client";
import { CaptureService } from "../src/services/capture";
import {
  InvalidMediaError,
  MAX_MEDIA_BYTES,
  SAFE_MEDIA_FILENAME,
  resolveMediaFile,
  saveUploadedMedia,
} from "../src/services/media";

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

async function failureOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof Error) return err;
    throw new Error(`Non-Error rejection: ${String(err)}`);
  }
  throw new Error("Expected the promise to reject, but it resolved");
}

const distance = (x1: number, y1: number, x2: number, y2: number): number => Math.hypot(x2 - x1, y2 - y1);

describe("media storage", () => {
  test("saveUploadedMedia saves allowlisted image, PDF, and text files and mirrors them to backupDir/media", async () => {
    const base = mkdtempSync(join(tmpdir(), "mind-media-save-"));
    const mediaDir = join(base, "media");
    const backupDir = join(base, "backups");
    try {
      const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      const png = await saveUploadedMedia(new File([pngBytes], "photo.png", { type: "image/png" }), {
        mediaDir,
        backupDir,
      });
      expect(SAFE_MEDIA_FILENAME.test(png.storedName)).toBe(true);
      expect(png.url).toBe(`/api/media/${png.storedName}`);
      expect(png.originalName).toBe("photo.png");
      expect(png.mediaKind).toBe("image");
      expect(png.mimeType).toBe("image/png");
      expect(png.sizeBytes).toBe(pngBytes.length);
      expect(png.extractedText).toBeNull();
      expect(existsSync(join(mediaDir, png.storedName))).toBe(true);
      expect(existsSync(join(mediaDir, `${png.storedName}.tmp`))).toBe(false);
      expect(existsSync(join(backupDir, "media", png.storedName))).toBe(true);
      expect([...readFileSync(join(mediaDir, png.storedName))]).toEqual([...pngBytes]);
      expect([...readFileSync(join(backupDir, "media", png.storedName))]).toEqual([...pngBytes]);

      const pdfBytes = new TextEncoder().encode("%PDF-1.7");
      const pdf = await saveUploadedMedia(new File([pdfBytes], "paper.pdf", { type: "application/pdf" }), {
        mediaDir,
        backupDir,
      });
      expect(pdf.mediaKind).toBe("pdf");
      expect(pdf.mimeType).toBe("application/pdf");
      expect(pdf.extractedText).toBeNull();
      expect(existsSync(join(mediaDir, pdf.storedName))).toBe(true);
      expect(existsSync(join(backupDir, "media", pdf.storedName))).toBe(true);

      const longText = `# Heading\n\n${"x".repeat(31000)}`;
      const md = await saveUploadedMedia(new File([longText], "notes.md", { type: "text/markdown" }), {
        mediaDir,
        backupDir,
      });
      expect(md.mediaKind).toBe("text");
      expect(md.mimeType).toBe("text/markdown; charset=utf-8");
      expect(md.extractedText?.length).toBe(30000);
      expect(md.extractedText?.startsWith("# Heading")).toBe(true);
      expect(existsSync(join(mediaDir, md.storedName))).toBe(true);
      expect(existsSync(join(backupDir, "media", md.storedName))).toBe(true);

      const txt = await saveUploadedMedia(new File(["plain text"], "plain.txt", { type: "text/plain" }), {
        mediaDir,
        backupDir,
      });
      expect(txt.mediaKind).toBe("text");
      expect(txt.mimeType).toBe("text/plain; charset=utf-8");
      expect(txt.extractedText).toBe("plain text");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("saveUploadedMedia rejects disallowed extensions, empty files, and files over 25 MiB", async () => {
    const base = mkdtempSync(join(tmpdir(), "mind-media-reject-"));
    const mediaDir = join(base, "media");
    try {
      for (const name of ["evil.html", "page.htm", "logo.svg", "tool.exe", "app.js"]) {
        const err = await failureOf(
          saveUploadedMedia(new File(["payload"], name, { type: "application/octet-stream" }), {
            mediaDir,
          }),
        );
        expect(err).toBeInstanceOf(InvalidMediaError);
        expect((err as InvalidMediaError).status).toBe(400);
        expect(err.message).toContain("Unsupported media type");
      }

      const emptyErr = await failureOf(
        saveUploadedMedia(new File([], "empty.png", { type: "image/png" }), { mediaDir }),
      );
      expect(emptyErr).toBeInstanceOf(InvalidMediaError);
      expect(emptyErr.message).toContain("empty");

      const oversizedErr = await failureOf(
        saveUploadedMedia(
          new File([new Uint8Array(MAX_MEDIA_BYTES + 1)], "huge.png", { type: "image/png" }),
          { mediaDir },
        ),
      );
      expect(oversizedErr).toBeInstanceOf(InvalidMediaError);
      expect(oversizedErr.message).toContain("exceeds");
      expect(existsSync(mediaDir)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("resolveMediaFile rejects traversal names and auto-recovers from backupDir/media", async () => {
    const base = mkdtempSync(join(tmpdir(), "mind-media-resolve-"));
    const mediaDir = join(base, "media");
    const backupDir = join(base, "backups");
    try {
      const bytes = new TextEncoder().encode("hello");
      const saved = await saveUploadedMedia(new File([bytes], "note.txt", { type: "text/plain" }), {
        mediaDir,
        backupDir,
      });
      expect(SAFE_MEDIA_FILENAME.test(saved.storedName)).toBe(true);
      expect(SAFE_MEDIA_FILENAME.test("../secret")).toBe(false);
      expect(SAFE_MEDIA_FILENAME.test("foo/bar.png")).toBe(false);

      expect(resolveMediaFile("../secret", { mediaDir, backupDir })).toBeNull();
      expect(resolveMediaFile("foo/bar.png", { mediaDir, backupDir })).toBeNull();
      expect(resolveMediaFile(`${saved.storedName}/..`, { mediaDir, backupDir })).toBeNull();
      expect(resolveMediaFile("evil.html", { mediaDir, backupDir })).toBeNull();
      expect(resolveMediaFile("media_deadbeef.png", { mediaDir, backupDir })).toBeNull();

      const local = resolveMediaFile(saved.storedName, { mediaDir, backupDir });
      expect(local).toEqual({
        path: join(mediaDir, saved.storedName),
        mime: "text/plain; charset=utf-8",
      });

      rmSync(join(mediaDir, saved.storedName));
      const recovered = resolveMediaFile(saved.storedName, { mediaDir, backupDir });
      expect(recovered).toEqual({
        path: join(backupDir, "media", saved.storedName),
        mime: "text/plain; charset=utf-8",
      });

      rmSync(join(backupDir, "media", saved.storedName));
      expect(resolveMediaFile(saved.storedName, { mediaDir, backupDir })).toBeNull();
      expect(resolveMediaFile(saved.storedName, { mediaDir })).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("CaptureService.ingestMedia", () => {
  let store: MindStore;
  let base: string;
  let mediaDir: string;
  let backupDir: string;

  beforeEach(() => {
    store = new MindStore(":memory:");
    base = mkdtempSync(join(tmpdir(), "mind-ingest-media-"));
    mediaDir = join(base, "media");
    backupDir = join(base, "backups");
  });

  afterEach(() => {
    store.close();
    rmSync(base, { recursive: true, force: true });
  });

  test("creates an attached source node via the LLM with all local media metadata", async () => {
    const anchor = store.createNode({ title: "Anchor", body: "anchor body", x: 0, y: 0, pinned: true });
    const analysis = {
      nodes_to_add: [
        {
          temp_id: "t1",
          title: "Cover photo card",
          body: "Summary of the cover photo",
          themes: ["Media"],
          near_node_id: anchor.id,
        },
      ],
      edges_to_add: [
        { from_ref: "t1", to_node_id: anchor.id, relation: "supports", reason: "Photo supports anchor" },
      ],
      clusters_to_create: [],
      theme_updates: [],
      proposals: [
        {
          op: "create_cluster",
          reason: "Media theme",
          payload: { title: "Media", node_ids: ["t1"] },
        },
      ],
    };
    const { llm, calls } = scriptedLlm([JSON.stringify(analysis)]);
    const service = CaptureService(store, llm);
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

    const result = await service.ingestMedia({
      file: new File([pngBytes], "cover.png", { type: "image/png" }),
      note: "cover note",
      attach_to_node_id: anchor.id,
      mediaDir,
      backupDir,
    });

    expect(result.fallback).toBe(false);
    expect(result.capture.source).toBe("web");
    expect(result.capture.raw_text).toBe("[file: cover.png] cover note");
    const node = result.node;
    expect(node.kind).toBe("source");
    expect(node.title).toBe("Cover photo card");
    expect(node.body).toBe("Summary of the cover photo");
    expect(node.themes).toEqual(["Media"]);
    expect(node.source?.url?.startsWith("/api/media/media_")).toBe(true);
    expect(node.source?.url?.endsWith(".png")).toBe(true);
    expect(node.source?.domain).toBe("local");
    expect(node.source?.site_name).toBe("cover.png");
    expect(node.source?.description).toBe("cover note");
    expect(node.source?.image_url).toBe(node.source?.url);
    expect(node.source?.favicon_url).toBeNull();
    expect(node.source?.extracted_text).toBeNull();
    expect(node.source?.fetch_error).toBeNull();
    expect(node.source?.read).toBe(false);
    expect(node.source?.media_kind).toBe("image");
    expect(node.source?.mime_type).toBe("image/png");
    expect(node.source?.file_name).toBe("cover.png");
    expect(node.source?.size_bytes).toBe(pngBytes.length);
    expect(distance(node.x, node.y, anchor.x, anchor.y)).toBeGreaterThanOrEqual(180);

    expect(result.edges.some((edge) => edge.to_node_id === anchor.id && edge.relation === "supports")).toBe(true);
    expect(
      result.edges.some(
        (edge) =>
          edge.from_node_id === anchor.id &&
          edge.to_node_id === node.id &&
          edge.relation === "part_of" &&
          edge.reason === "Attached source",
      ),
    ).toBe(true);
    expect(result.proposals[0]?.payload.node_ids).toEqual([node.id]);
    expect(result.proposals[0]?.capture_id).toBe(result.capture.id);

    const filename = (node.source?.url ?? "").slice("/api/media/".length);
    expect(existsSync(join(mediaDir, filename))).toBe(true);
    expect(existsSync(join(backupDir, "media", filename))).toBe(true);
    expect(store.listSnapshots()[0]?.actor).toBe("llm_auto_add");
    expect(store.listSnapshots()[0]?.summary).toBe("Captured media: Cover photo card");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.tier).toBe("fast");
    expect(calls[0]?.maxTokens).toBe(65536);
    expect(calls[0]?.userPrompt).toContain("Existing board JSON");
    expect(calls[0]?.userPrompt).toContain("cover.png");
    expect(calls[0]?.userPrompt).toContain("cover note");
  });

  test("degrades to a media-backed source node with attachment edge when the LLM fails", async () => {
    const anchor = store.createNode({ title: "Anchor", body: "anchor body", x: 0, y: 0 });
    const { llm } = throwingLlm("connection refused");
    const service = CaptureService(store, llm);
    const text = "# Notes\n\nKeep it simple.";

    const result = await service.ingestMedia({
      file: new File([text], "notes.md", { type: "text/markdown" }),
      attach_to_node_id: anchor.id,
      mediaDir,
      backupDir,
    });

    expect(result.fallback).toBe(true);
    expect(result.capture.raw_text).toBe("[file: notes.md]");
    expect(result.node.kind).toBe("source");
    expect(result.node.title).toBe("notes.md");
    expect(result.node.body).toBe(`${text.length} B`);
    expect(result.node.source?.media_kind).toBe("text");
    expect(result.node.source?.mime_type).toBe("text/markdown; charset=utf-8");
    expect(result.node.source?.file_name).toBe("notes.md");
    expect(result.node.source?.size_bytes).toBe(text.length);
    expect(result.node.source?.extracted_text).toBe(text);
    expect(result.node.meta.llm_fallback).toBe(true);
    expect(String(result.node.meta.llm_error)).toContain("connection refused");
    expect(result.proposals).toEqual([]);
    expect(result.edges).toHaveLength(1);
    expect(result.edges[0]?.from_node_id).toBe(anchor.id);
    expect(result.edges[0]?.to_node_id).toBe(result.node.id);
    expect(result.edges[0]?.relation).toBe("part_of");
    expect(distance(result.node.x, result.node.y, anchor.x, anchor.y)).toBeGreaterThanOrEqual(180);
    expect(store.listSnapshots()[0]?.actor).toBe("llm_auto_add");
  });

  test("caps the extracted text excerpt sent to the LLM at 3000 characters", async () => {
    const analysis = {
      nodes_to_add: [{ temp_id: "t1", title: "Long text", body: "Long text summary", themes: [] }],
      edges_to_add: [],
      clusters_to_create: [],
      theme_updates: [],
      proposals: [],
    };
    const { llm, calls } = scriptedLlm([JSON.stringify(analysis)]);
    const service = CaptureService(store, llm);
    const text = "Z".repeat(4000);

    const result = await service.ingestMedia({
      file: new File([text], "long.txt", { type: "text/plain" }),
      mediaDir,
      backupDir,
    });

    expect(result.fallback).toBe(false);
    expect(result.node.source?.extracted_text).toBe(text);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.userPrompt).toContain("Z".repeat(3000));
    expect(calls[0]?.userPrompt).not.toContain("Z".repeat(3001));
  });
});
