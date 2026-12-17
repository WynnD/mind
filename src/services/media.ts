import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";

export const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
export const SAFE_MEDIA_FILENAME = /^media_[a-f0-9-]+\.[a-z0-9]+$/;

const MAX_TEXT_CHARS = 30000;

export type MediaKind = "image" | "pdf" | "audio" | "video" | "text";

interface MediaAllowlistEntry {
  mime: string;
  kind: MediaKind;
}

const MEDIA_ALLOWLIST: Record<string, MediaAllowlistEntry> = {
  ".png": { mime: "image/png", kind: "image" },
  ".jpg": { mime: "image/jpeg", kind: "image" },
  ".jpeg": { mime: "image/jpeg", kind: "image" },
  ".webp": { mime: "image/webp", kind: "image" },
  ".gif": { mime: "image/gif", kind: "image" },
  ".pdf": { mime: "application/pdf", kind: "pdf" },
  ".mp3": { mime: "audio/mpeg", kind: "audio" },
  ".m4a": { mime: "audio/mp4", kind: "audio" },
  ".wav": { mime: "audio/wav", kind: "audio" },
  ".ogg": { mime: "audio/ogg", kind: "audio" },
  ".mp4": { mime: "video/mp4", kind: "video" },
  ".webm": { mime: "video/webm", kind: "video" },
  ".mov": { mime: "video/quicktime", kind: "video" },
  ".txt": { mime: "text/plain; charset=utf-8", kind: "text" },
  ".md": { mime: "text/markdown; charset=utf-8", kind: "text" },
};

export class InvalidMediaError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = "InvalidMediaError";
  }
}

export interface MediaDirs {
  mediaDir: string;
  backupDir?: string;
}

export interface SavedMedia {
  storedName: string;
  url: string;
  originalName: string;
  mediaKind: MediaKind;
  mimeType: string;
  sizeBytes: number;
  extractedText: string | null;
}

function atomicWriteBinary(path: string, bytes: Uint8Array): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, bytes);
  try {
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export async function saveUploadedMedia(file: File, dirs: MediaDirs): Promise<SavedMedia> {
  const originalName = file.name;
  const ext = extname(originalName).toLowerCase();
  const entry = MEDIA_ALLOWLIST[ext];
  if (!entry) {
    throw new InvalidMediaError(`Unsupported media type: ${ext.length > 0 ? ext : "(no extension)"}`);
  }
  if (file.size <= 0) throw new InvalidMediaError("Media file is empty");
  if (file.size > MAX_MEDIA_BYTES) {
    throw new InvalidMediaError(`Media file exceeds the ${MAX_MEDIA_BYTES} byte limit`);
  }

  const storedName = `media_${randomUUID().slice(0, 12)}${ext}`;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength > MAX_MEDIA_BYTES) {
    throw new InvalidMediaError(`Media file exceeds the ${MAX_MEDIA_BYTES} byte limit`);
  }

  mkdirSync(dirs.mediaDir, { recursive: true });
  atomicWriteBinary(join(dirs.mediaDir, storedName), bytes);
  if (dirs.backupDir) {
    const backupMediaDir = join(dirs.backupDir, "media");
    mkdirSync(backupMediaDir, { recursive: true });
    atomicWriteBinary(join(backupMediaDir, storedName), bytes);
  }

  const extractedText =
    entry.kind === "text" ? new TextDecoder("utf-8").decode(bytes).slice(0, MAX_TEXT_CHARS) : null;

  return {
    storedName,
    url: `/api/media/${storedName}`,
    originalName,
    mediaKind: entry.kind,
    mimeType: entry.mime,
    sizeBytes: bytes.byteLength,
    extractedText,
  };
}

export function resolveMediaFile(filename: string, dirs: MediaDirs): { path: string; mime: string } | null {
  if (!SAFE_MEDIA_FILENAME.test(filename)) return null;
  const ext = extname(filename).toLowerCase();
  const entry = MEDIA_ALLOWLIST[ext];
  if (!entry) return null;

  const primary = join(dirs.mediaDir, filename);
  if (existsSync(primary)) return { path: primary, mime: entry.mime };

  if (dirs.backupDir) {
    const mirror = join(dirs.backupDir, "media", filename);
    if (existsSync(mirror)) return { path: mirror, mime: entry.mime };
  }
  return null;
}
