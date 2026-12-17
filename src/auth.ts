import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE_NAME = "mind_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_TTL_SEC = 30 * 24 * 60 * 60;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_MAX_ATTEMPTS = 10;

export function verifyPassword(given: string, configured: string): boolean {
  const givenDigest = createHash("sha256").update(given, "utf8").digest();
  const configuredDigest = createHash("sha256").update(configured, "utf8").digest();
  return timingSafeEqual(givenDigest, configuredDigest);
}

export function deriveSessionKey(secret: string): Buffer {
  return createHash("sha256").update(`mind-session-v1:${secret}`, "utf8").digest();
}

export function createSessionToken(key: Buffer, ttlMs: number = SESSION_TTL_MS): string {
  const payload = {
    exp: Date.now() + ttlMs,
    nonce: randomBytes(16).toString("hex"),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = createHmac("sha256", key).update(payloadB64).digest("base64url");
  return `${payloadB64}.${signature}`;
}

function readCookie(header: string, name: string): string | null {
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const separator = trimmed.indexOf("=");
    if (separator <= 0) continue;
    if (trimmed.slice(0, separator).trim() !== name) continue;
    return trimmed.slice(separator + 1).trim();
  }
  return null;
}

function verifySessionToken(token: string, key: Buffer): boolean {
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const payloadB64 = parts[0] ?? "";
  const signature = parts[1] ?? "";
  if (payloadB64.length === 0 || signature.length === 0) return false;

  const expected = Buffer.from(createHmac("sha256", key).update(payloadB64).digest("base64url"), "utf8");
  const given = Buffer.from(signature, "utf8");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;

  try {
    const decoded = Buffer.from(payloadB64, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(decoded);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    const exp = (parsed as Record<string, unknown>).exp;
    if (typeof exp !== "number" || !Number.isFinite(exp)) return false;
    return Date.now() < exp;
  } catch {
    return false;
  }
}

export function verifySessionCookie(cookieHeader: string | null, key: Buffer): boolean {
  if (!cookieHeader) return false;
  const token = readCookie(cookieHeader, SESSION_COOKIE_NAME);
  if (token === null) return false;
  return verifySessionToken(token, key);
}

export function buildSessionCookie(token: string, opts: { secure: boolean; maxAgeSec: number }): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${opts.maxAgeSec}`,
  ];
  if (opts.secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearCookie(secure: boolean): string {
  const parts = [`${SESSION_COOKIE_NAME}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clientIp(req: Request): string {
  const cfConnectingIp = req.headers.get("cf-connecting-ip")?.trim();
  if (cfConnectingIp) return cfConnectingIp;
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return "local";
}

export class LoginRateLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxFailures: number;

  constructor(windowMs: number = LOGIN_WINDOW_MS, maxFailures: number = LOGIN_MAX_ATTEMPTS) {
    this.windowMs = windowMs;
    this.maxFailures = maxFailures;
  }

  /** Returns seconds to wait when blocked, or null when the attempt is allowed. */
  check(ip: string, now: number = Date.now()): number | null {
    const attempts = this.prune(ip, now);
    if (attempts.length < this.maxFailures) return null;
    const oldest = attempts[0] ?? now;
    const retryMs = oldest + this.windowMs - now;
    return Math.max(1, Math.ceil(retryMs / 1000));
  }

  recordFailure(ip: string, now: number = Date.now()): void {
    const attempts = this.prune(ip, now);
    attempts.push(now);
    this.failures.set(ip, attempts);
  }

  reset(ip: string): void {
    this.failures.delete(ip);
  }

  private prune(ip: string, now: number): number[] {
    const stored = this.failures.get(ip);
    if (!stored) return [];
    const cutoff = now - this.windowMs;
    const kept = stored.filter((timestamp) => timestamp > cutoff);
    if (kept.length === 0) this.failures.delete(ip);
    else if (kept.length !== stored.length) this.failures.set(ip, kept);
    return kept;
  }
}
