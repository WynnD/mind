import { timingSafeEqual } from "node:crypto";
import { extname, join, resolve, sep } from "node:path";
import {
  LoginRateLimiter,
  SESSION_TTL_MS,
  SESSION_TTL_SEC,
  buildClearCookie,
  buildSessionCookie,
  clientIp,
  createSessionToken,
  deriveSessionKey,
  verifyPassword,
  verifySessionCookie,
} from "./auth";
import type { MindStore } from "./db/store";
import type {
  Cluster,
  EdgeRelation,
  EdgeStrength,
  InsightStatus,
  MindNode,
  SuggestionStatus,
  TaskStatus,
} from "./db/types";
import { EdgeRelationSchema } from "./llm/schema";
import type { CaptureServiceHandle } from "./services/capture";
import { computePlacement } from "./services/capture";
import {
  InsightNotFoundError,
  InsightValidationError,
  type InsightServiceHandle,
} from "./services/insights";
import { autoPullUnpinned } from "./services/layout";
import { InvalidMediaError, resolveMediaFile } from "./services/media";
import {
  ResearchNotConfiguredError,
  ResearchNotFoundError,
  ResearchValidationError,
  type ResearchServiceHandle,
} from "./services/research";
import {
  SuggestionNotFoundError,
  SuggestionValidationError,
  type SuggestionServiceHandle,
} from "./services/suggestions";
import { InvalidUrlError, SsrfBlockedError } from "./services/url-preview";

export interface CreateAppOptions {
  store: MindStore;
  captureService: CaptureServiceHandle;
  researchService?: ResearchServiceHandle;
  insightService?: InsightServiceHandle;
  suggestionService?: SuggestionServiceHandle;
  captureToken?: string;
  authPassword?: string;
  sessionSecret?: string;
  staticDir?: string;
  mediaDir?: string;
  backupDir?: string;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json",
  ".webmanifest": "application/manifest+json",
};

function json(data: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (text.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

async function readJsonValue(req: Request): Promise<unknown> {
  const text = await req.text();
  if (text.trim().length === 0) throw new HttpError(400, "Request body is required");
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new HttpError(400, `${field} must be a string`);
  if (value.trim().length === 0) throw new HttpError(400, `${field} must not be empty`);
  return value;
}

function asOptionalString(value: unknown, field: string): string {
  if (value === undefined) return "";
  return asString(value, field);
}

function asNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new HttpError(400, `${field} must be a finite number`);
  }
  return value;
}

function asEdgeStrength(value: unknown): EdgeStrength {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 3) {
    throw new HttpError(400, "strength must be 1, 2, or 3");
  }
  return value as EdgeStrength;
}

function asStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new HttpError(400, `${field} must be an array of strings`);
  }
  return value as string[];
}

function decodeRouteParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(404, "Not found");
  }
}

function bearerTokenOf(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? null;
}

function tokensMatch(given: string, expected: string): boolean {
  const givenBytes = Buffer.from(given, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  // timingSafeEqual throws on length mismatch; comparing lengths first keeps the timing equal enough.
  return givenBytes.length === expectedBytes.length && timingSafeEqual(givenBytes, expectedBytes);
}

function isSecureRequest(req: Request): boolean {
  const forwardedProto = req.headers.get("x-forwarded-proto");
  return req.url.startsWith("https:") || forwardedProto?.trim().toLowerCase() === "https";
}

async function serveStatic(rootDir: string | undefined, pathname: string): Promise<Response | null> {
  if (!rootDir) return null;
  const root = resolve(rootDir);
  const target = resolve(root, "." + pathname);
  if (target !== root && !target.startsWith(root + sep)) return null;

  const isIndexPath = pathname === "/" || target === root;
  const filePath = isIndexPath ? join(root, "index.html") : target;
  const file = Bun.file(filePath);
  if (await file.exists()) {
    return new Response(file, {
      headers: { "Content-Type": CONTENT_TYPES[extname(filePath)] ?? "application/octet-stream" },
    });
  }

  // SPA fallback: extension-less routes render the index bundle.
  if (extname(pathname).length === 0) {
    const index = Bun.file(join(root, "index.html"));
    if (await index.exists()) {
      return new Response(index, { headers: { "Content-Type": CONTENT_TYPES[".html"] ?? "text/html" } });
    }
  }
  return null;
}

export function createApp(options: CreateAppOptions): AppHandler {
  const {
    store,
    captureService,
    researchService,
    insightService,
    suggestionService,
    captureToken,
    authPassword,
    sessionSecret,
    staticDir,
    mediaDir,
    backupDir,
  } = options;
  const configuredPassword = authPassword && authPassword.length > 0 ? authPassword : undefined;
  const sessionKey =
    configuredPassword !== undefined
      ? deriveSessionKey(sessionSecret && sessionSecret.length > 0 ? sessionSecret : configuredPassword)
      : null;
  const loginLimiter = new LoginRateLimiter();
  const NOT_CONFIGURED_MESSAGE = "Research is not configured (SEARXNG_URL is not set)";
  const SUGGESTIONS_NOT_CONFIGURED_MESSAGE = "Suggestions service is not configured";

  function graphWithResearch(includeArchived = false) {
    return {
      ...store.getGraph(includeArchived),
      researching_ids: researchService?.getActiveTargetIds() ?? [],
      research_enabled: researchService?.isConfigured() ?? false,
    };
  }

  function hasValidBearer(req: Request): boolean {
    if (!captureToken) return false;
    const token = bearerTokenOf(req);
    return token !== null && tokensMatch(token, captureToken);
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    if (path === "/healthz" && method === "GET") return json({ ok: true });

    if (path.startsWith("/api/")) {
      if (path === "/api/auth/status" && method === "GET") {
        const devNoAuth = process.env.DEV_NO_AUTH === "1";
        const sessionValid = sessionKey !== null && verifySessionCookie(req.headers.get("cookie"), sessionKey);
        const authenticated =
          configuredPassword !== undefined ? devNoAuth || sessionValid || hasValidBearer(req) : true;
        return json({ auth_required: configuredPassword !== undefined, authenticated });
      }

      if (path === "/api/auth/login" && method === "POST") {
        if (configuredPassword === undefined) return json({ ok: true });

        const ip = clientIp(req);
        const retryAfter = loginLimiter.check(ip);
        if (retryAfter !== null) {
          return json({ error: "Too many login attempts" }, 429, { "Retry-After": String(retryAfter) });
        }

        const body = await readJson(req);
        if (typeof body.password !== "string") throw new HttpError(400, "password must be a string");
        if (!verifyPassword(body.password, configuredPassword)) {
          loginLimiter.recordFailure(ip);
          throw new HttpError(401, "Invalid password");
        }

        loginLimiter.reset(ip);
        const key = sessionKey ?? deriveSessionKey(configuredPassword);
        const token = createSessionToken(key, SESSION_TTL_MS);
        const secure = isSecureRequest(req);
        return json({ ok: true }, 200, {
          "Set-Cookie": buildSessionCookie(token, { secure, maxAgeSec: SESSION_TTL_SEC }),
        });
      }

      if (path === "/api/auth/logout" && method === "POST") {
        return json({ ok: true }, 200, { "Set-Cookie": buildClearCookie(isSecureRequest(req)) });
      }

      if (process.env.DEV_NO_AUTH !== "1") {
        if (configuredPassword !== undefined) {
          const sessionValid = sessionKey !== null && verifySessionCookie(req.headers.get("cookie"), sessionKey);
          if (!sessionValid && !hasValidBearer(req)) throw new HttpError(401, "Unauthorized");
        } else if (captureToken) {
          const isCaptureIngest = (path === "/api/capture" || path === "/api/sources") && method === "POST";
          if (isCaptureIngest && !hasValidBearer(req)) throw new HttpError(401, "Unauthorized");
        }
      }

      if (path === "/api/graph" && method === "GET") {
        return json(graphWithResearch(url.searchParams.get("includeArchived") === "1"));
      }

      if (path === "/api/export.json" && method === "GET") {
        return json(store.getExportJson());
      }

      if (path === "/api/snapshots" && method === "GET") {
        return json(store.listSnapshots());
      }

      const snapshotDetailMatch = /^\/api\/snapshots\/([^/]+)$/.exec(path);
      if (snapshotDetailMatch && method === "GET") {
        const id = decodeRouteParam(snapshotDetailMatch[1] ?? "");
        const detail = store.getSnapshotDetail(id);
        if (!detail) throw new HttpError(404, "Snapshot not found");
        return json(detail);
      }

      if (path === "/api/capture" && method === "POST") {
        const body = await readJson(req);
        const text = asString(body.text, "text");
        const rawSource = body.source ?? "web";
        if (rawSource !== "web" && rawSource !== "phone" && rawSource !== "watch") {
          throw new HttpError(400, "source must be one of: web, phone, watch");
        }
        const capturedAt = body.captured_at === undefined ? undefined : asString(body.captured_at, "captured_at");
        try {
          const result = await captureService.ingestCapture({
            text,
            source: rawSource,
            ...(capturedAt !== undefined ? { captured_at: capturedAt } : {}),
          });
          researchService?.scheduleAutoResearch(result);
          return json({ ...result, graph: graphWithResearch() }, 201);
        } catch (err) {
          if (err instanceof InvalidUrlError || err instanceof SsrfBlockedError) {
            throw new HttpError(400, err.message);
          }
          throw err;
        }
      }

      if (path === "/api/sources" && method === "POST") {
        const body = await readJson(req);
        const url = asString(body.url, "url");
        let note: string | undefined;
        if (body.note !== undefined) {
          if (typeof body.note !== "string") throw new HttpError(400, "note must be a string");
          note = body.note;
        }
        let attachToNodeId: string | undefined;
        if (body.attach_to_node_id !== undefined) {
          attachToNodeId = asString(body.attach_to_node_id, "attach_to_node_id");
        }
        const rawSource = body.source ?? "web";
        if (rawSource !== "web" && rawSource !== "phone" && rawSource !== "watch") {
          throw new HttpError(400, "source must be one of: web, phone, watch");
        }
        try {
          const result = await captureService.ingestSource({
            url,
            ...(note !== undefined ? { note } : {}),
            ...(attachToNodeId !== undefined ? { attach_to_node_id: attachToNodeId } : {}),
            source: rawSource,
          });
          return json({ ...result, graph: graphWithResearch() }, 201);
        } catch (err) {
          if (err instanceof InvalidUrlError || err instanceof SsrfBlockedError) {
            throw new HttpError(400, err.message);
          }
          throw err;
        }
      }

      if (path === "/api/media" && method === "POST") {
        if (!mediaDir) throw new HttpError(400, "Media uploads are not configured");
        let form: FormData;
        try {
          form = await req.formData();
        } catch {
          throw new HttpError(400, "Expected multipart/form-data");
        }

        const rawFile = form.get("file");
        if (!(rawFile instanceof File)) throw new HttpError(400, "file is required");
        const rawNote = form.get("note");
        if (rawNote !== null && typeof rawNote !== "string") throw new HttpError(400, "note must be a string");
        const rawAttach = form.get("attach_to_node_id");
        if (rawAttach !== null && typeof rawAttach !== "string") {
          throw new HttpError(400, "attach_to_node_id must be a string");
        }
        const note = rawNote !== null && rawNote.trim().length > 0 ? rawNote : undefined;
        const attachToNodeId =
          rawAttach !== null && rawAttach.trim().length > 0 ? rawAttach : undefined;

        try {
          const result = await captureService.ingestMedia({
            file: rawFile,
            ...(note !== undefined ? { note } : {}),
            ...(attachToNodeId !== undefined ? { attach_to_node_id: attachToNodeId } : {}),
            mediaDir,
            ...(backupDir !== undefined ? { backupDir } : {}),
          });
          return json({ ...result, graph: graphWithResearch() }, 201);
        } catch (err) {
          if (err instanceof InvalidMediaError) throw new HttpError(400, err.message);
          throw err;
        }
      }

      const mediaMatch = /^\/api\/media\/([^/]+)$/.exec(path);
      if (mediaMatch && method === "GET") {
        if (!mediaDir) throw new HttpError(404, "Media not found");
        const filename = decodeRouteParam(mediaMatch[1] ?? "");
        const resolved = resolveMediaFile(filename, {
          mediaDir,
          ...(backupDir !== undefined ? { backupDir } : {}),
        });
        if (!resolved) throw new HttpError(404, "Media not found");
        return new Response(Bun.file(resolved.path), {
          headers: {
            "Content-Type": resolved.mime,
            "Content-Disposition": "inline",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, max-age=86400",
          },
        });
      }

      if (path === "/api/nodes" && method === "POST") {
        const body = await readJson(req);
        const title = asString(body.title, "title");
        const nodeBody = asString(body.body, "body");
        const clusterId =
          body.cluster_id === undefined || body.cluster_id === null
            ? null
            : asString(body.cluster_id, "cluster_id");
        const placement =
          body.x === undefined && body.y === undefined
            ? computePlacement({}, store.getGraph().nodes)
            : { x: asNumber(body.x, "x"), y: asNumber(body.y, "y") };
        const pinned = body.pinned === undefined ? false : body.pinned === true;
        const themes = body.themes === undefined ? [] : asStringArray(body.themes, "themes");
        const captureIds = body.capture_ids === undefined ? [] : asStringArray(body.capture_ids, "capture_ids");
        let meta: Record<string, unknown> = {};
        if (body.meta !== undefined) {
          if (typeof body.meta !== "object" || body.meta === null || Array.isArray(body.meta)) {
            throw new HttpError(400, "meta must be an object");
          }
          meta = body.meta as Record<string, unknown>;
        }

        let node;
        try {
          node = store.createNode({
            title,
            body: nodeBody,
            cluster_id: clusterId,
            themes,
            x: placement.x,
            y: placement.y,
            pinned,
            capture_ids: captureIds,
            meta,
          });
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : "Could not create node");
        }
        store.writeSnapshot("user", `Created node: ${title.slice(0, 60)}`);
        return json({ node, graph: graphWithResearch() }, 201);
      }

      if (path === "/api/nodes/positions" && method === "POST") {
        const raw = await readJsonValue(req);
        const entries = Array.isArray(raw)
          ? raw
          : typeof raw === "object" && raw !== null && Array.isArray((raw as Record<string, unknown>).positions)
            ? ((raw as Record<string, unknown>).positions as unknown[])
            : null;
        if (!entries) throw new HttpError(400, "Expected an array of { id, x, y, pinned? }");

        let updated = 0;
        // Atomic batch: a missing node rolls back opaque-partial writes from earlier entries in the loop.
        store.transaction(() => {
          for (const entry of entries) {
            if (typeof entry !== "object" || entry === null) throw new HttpError(400, "Invalid position entry");
            const position = entry as Record<string, unknown>;
            const id = asString(position.id, "id");
            const x = asNumber(position.x, "x");
            const y = asNumber(position.y, "y");
            const pinned = position.pinned === undefined ? undefined : position.pinned === true;
            const node = store.updateNode(id, { x, y, ...(pinned !== undefined ? { pinned } : {}) });
            if (node === null) throw new HttpError(404, `Node not found: ${id}`);
            updated += 1;
          }
        });
        if (updated > 0) store.writeSnapshot("user", "Updated layout");
        return json({ updated, graph: graphWithResearch() });
      }

      const nodeResearchMatch = /^\/api\/nodes\/([^/]+)\/research$/.exec(path);
      if (nodeResearchMatch) {
        const id = decodeRouteParam(nodeResearchMatch[1] ?? "");
        if (method === "POST") {
          if (!researchService) throw new HttpError(400, NOT_CONFIGURED_MESSAGE);
          try {
            if (url.searchParams.get("async") === "1") {
              researchService.startNodeResearchAsync(id);
              return json({ started: true, graph: graphWithResearch() }, 202);
            }
            const result = await researchService.researchNode(id, { trigger: "manual" });
            return json({
              brief: result.brief,
              added_sources: result.added_sources,
              graph: graphWithResearch(),
            });
          } catch (err) {
            if (err instanceof ResearchNotFoundError) throw new HttpError(404, err.message);
            if (err instanceof ResearchValidationError || err instanceof ResearchNotConfiguredError) {
              throw new HttpError(400, err.message);
            }
            throw new HttpError(
              502,
              `Research failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        if (method === "DELETE") {
          const body = await readJson(req);
          const removeSources =
            url.searchParams.get("removeSources") === "1" || body.remove_sources === true;
          const existing = store.getNode(id);
          if (!existing) throw new HttpError(404, "Node not found");
          try {
            const result = store.dismissNodeResearch(id, removeSources);
            return json({
              node: result.node,
              archived_source_ids: result.archivedSourceIds,
              graph: graphWithResearch(),
            });
          } catch (err) {
            if (err instanceof Error && /not found/i.test(err.message)) {
              throw new HttpError(404, err.message);
            }
            throw err;
          }
        }
      }

      const nodeMatch = /^\/api\/nodes\/([^/]+)$/.exec(path);
      if (nodeMatch) {
        const id = decodeURIComponent(nodeMatch[1] ?? "");
        if (method === "PATCH") {
          const body = await readJson(req);
          const patch: Partial<
            Pick<MindNode, "title" | "body" | "status" | "cluster_id" | "themes" | "x" | "y" | "pinned" | "meta">
          > = {};
          let positionOnly = true;
          if (body.title !== undefined) {
            patch.title = asString(body.title, "title");
            positionOnly = false;
          }
          if (body.body !== undefined) {
            patch.body = asString(body.body, "body");
            positionOnly = false;
          }
          if (body.status !== undefined) {
            if (body.status !== "active" && body.status !== "archived") {
              throw new HttpError(400, "status must be active or archived");
            }
            patch.status = body.status;
            positionOnly = false;
          }
          if (body.cluster_id !== undefined) {
            if (body.cluster_id !== null && typeof body.cluster_id !== "string") {
              throw new HttpError(400, "cluster_id must be a string or null");
            }
            patch.cluster_id = body.cluster_id as string | null;
            positionOnly = false;
          }
          if (body.themes !== undefined) {
            patch.themes = asStringArray(body.themes, "themes");
            positionOnly = false;
          }
          if (body.x !== undefined) patch.x = asNumber(body.x, "x");
          if (body.y !== undefined) patch.y = asNumber(body.y, "y");
          if (body.pinned !== undefined) {
            if (typeof body.pinned !== "boolean") throw new HttpError(400, "pinned must be a boolean");
            patch.pinned = body.pinned;
          }
          if (body.meta !== undefined) {
            if (typeof body.meta !== "object" || body.meta === null || Array.isArray(body.meta)) {
              throw new HttpError(400, "meta must be an object");
            }
            patch.meta = body.meta as Record<string, unknown>;
            positionOnly = false;
          }
          let sourceRead: boolean | undefined;
          if (body.source_read !== undefined) {
            if (typeof body.source_read !== "boolean") throw new HttpError(400, "source_read must be a boolean");
            sourceRead = body.source_read;
            positionOnly = false;
          }
          if (Object.keys(patch).length === 0 && sourceRead === undefined) {
            throw new HttpError(400, "No updatable fields provided");
          }
          if (sourceRead !== undefined) {
            const existing = store.getGraph(true).nodes.find((item) => item.id === id);
            if (!existing) throw new HttpError(404, "Node not found");
            if (existing.kind !== "source") {
              throw new HttpError(400, "source_read can only be set on source nodes");
            }
          }

          let node: MindNode | null = null;
          try {
            if (Object.keys(patch).length > 0) {
              node = store.updateNode(id, patch);
              if (node === null) throw new HttpError(404, "Node not found");
            }
            if (sourceRead !== undefined) {
              node = store.setNodeSourceRead(id, sourceRead);
              if (node === null) throw new HttpError(404, "Node not found");
            }
          } catch (err) {
            if (err instanceof HttpError) throw err;
            throw new HttpError(400, err instanceof Error ? err.message : "Could not update node");
          }
          if (!positionOnly || body.snapshot === true) {
            store.writeSnapshot("user", `Updated node: ${id}`);
          }
          return json({ node, graph: graphWithResearch() });
        }

        if (method === "DELETE") {
          const node = store.archiveNode(id);
          if (node === null) throw new HttpError(404, "Node not found");
          store.writeSnapshot("user", `Archived node: ${id}`);
          return json({ node, graph: graphWithResearch() });
        }
      }

      if (path === "/api/tasks" && method === "GET") {
        const rawStatus = url.searchParams.get("status");
        if (rawStatus !== null && rawStatus !== "todo" && rawStatus !== "done" && rawStatus !== "deleted") {
          throw new HttpError(400, "status must be todo, done, or deleted");
        }
        const nodeId = url.searchParams.get("node_id");
        return json(
          store.listTasksFiltered({
            ...(rawStatus !== null ? { status: rawStatus as TaskStatus } : {}),
            ...(nodeId !== null && nodeId.trim().length > 0 ? { nodeId } : {}),
          }),
        );
      }

      if (path === "/api/tasks" && method === "POST") {
        const body = await readJson(req);
        const title = asString(body.title, "title");
        let dueDate: string | null = null;
        if (body.due_date !== undefined && body.due_date !== null) {
          if (typeof body.due_date !== "string" || body.due_date.trim().length === 0) {
            throw new HttpError(400, "due_date must be a string or null");
          }
          dueDate = body.due_date;
        }
        const linkedNodeIds = body.linked_node_ids === undefined ? [] : asStringArray(body.linked_node_ids, "linked_node_ids");
        let task;
        try {
          task = store.createTask({ title, due_date: dueDate, linked_node_ids: linkedNodeIds });
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : "Could not create task");
        }
        store.writeSnapshot("user", `Created task: ${task.title.slice(0, 60)}`);
        return json({ task, graph: graphWithResearch() }, 201);
      }

      const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(path);
      if (taskMatch) {
        const id = decodeURIComponent(taskMatch[1] ?? "");
        if (method === "PATCH") {
          const body = await readJson(req);
          const patch: Partial<{
            title: string;
            due_date: string | null;
            status: TaskStatus;
            linked_node_ids: string[];
          }> = {};
          if (body.title !== undefined) patch.title = asString(body.title, "title");
          if (body.due_date !== undefined) {
            if (body.due_date === null) {
              patch.due_date = null;
            } else if (typeof body.due_date !== "string" || body.due_date.trim().length === 0) {
              throw new HttpError(400, "due_date must be a string or null");
            } else {
              patch.due_date = body.due_date;
            }
          }
          if (body.status !== undefined) {
            if (body.status !== "todo" && body.status !== "done" && body.status !== "deleted") {
              throw new HttpError(400, "status must be todo, done, or deleted");
            }
            patch.status = body.status;
          }
          if (body.linked_node_ids !== undefined) {
            patch.linked_node_ids = asStringArray(body.linked_node_ids, "linked_node_ids");
          }
          if (Object.keys(patch).length === 0) throw new HttpError(400, "No updatable fields provided");
          let task;
          try {
            task = store.updateTask(id, patch);
          } catch (err) {
            throw new HttpError(400, err instanceof Error ? err.message : "Could not update task");
          }
          if (task === null) throw new HttpError(404, "Task not found");
          store.writeSnapshot("user", `Updated task: ${task.title.slice(0, 60)}`);
          return json({ task, graph: graphWithResearch() });
        }

        if (method === "DELETE") {
          const task = store.softDeleteTask(id);
          if (task === null) throw new HttpError(404, "Task not found");
          store.writeSnapshot("user", `Deleted task: ${task.title.slice(0, 60)}`);
          return json({ task, graph: graphWithResearch() });
        }
      }

      if (path === "/api/insights" && method === "GET") {
        const rawStatus = url.searchParams.get("status");
        if (rawStatus !== null && rawStatus !== "suggested" && rawStatus !== "saved" && rawStatus !== "dismissed") {
          throw new HttpError(400, "status must be suggested, saved, or dismissed");
        }
        const nodeId = url.searchParams.get("node_id");
        const includeDismissed = url.searchParams.get("includeDismissed") === "1";
        return json(
          store.listInsightsFiltered({
            ...(rawStatus !== null ? { status: rawStatus as InsightStatus } : {}),
            includeDismissed,
            ...(nodeId !== null && nodeId.trim().length > 0 ? { nodeId } : {}),
          }),
        );
      }

      if (path === "/api/insights" && method === "POST") {
        const body = await readJson(req);
        const narrative = asString(body.narrative, "narrative");
        const nodeIds = asStringArray(body.node_ids, "node_ids");
        if (nodeIds.length < 2) {
          throw new HttpError(400, "node_ids must contain at least two node IDs");
        }
        let title: string | undefined;
        if (body.title !== undefined) {
          if (typeof body.title !== "string") throw new HttpError(400, "title must be a string");
          title = body.title;
        }
        let hypothesis: string | undefined;
        if (body.hypothesis !== undefined) {
          if (typeof body.hypothesis !== "string") throw new HttpError(400, "hypothesis must be a string");
          hypothesis = body.hypothesis;
        }
        let status: "saved" | "suggested" = "saved";
        if (body.status !== undefined) {
          if (body.status !== "saved" && body.status !== "suggested") {
            throw new HttpError(400, "status must be saved or suggested");
          }
          status = body.status;
        }
        let insight;
        try {
          insight = store.createInsight({
            ...(title !== undefined ? { title } : {}),
            narrative,
            ...(hypothesis !== undefined ? { hypothesis } : {}),
            node_ids: nodeIds,
            status,
            origin: "user",
          });
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : "Could not create insight");
        }
        store.writeSnapshot("user", `Created insight: ${(insight.title || insight.narrative).slice(0, 60)}`);
        return json({ insight, graph: graphWithResearch() }, 201);
      }

      if (path === "/api/insights/discover" && method === "POST") {
        if (!insightService) throw new HttpError(400, "Insights service is not configured");
        try {
          const result = await insightService.discoverInsights();
          return json({ ...result, graph: graphWithResearch() });
        } catch (err) {
          if (err instanceof InsightValidationError) throw new HttpError(400, err.message);
          throw new HttpError(
            502,
            `Discover insights failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (path === "/api/insights/draft" && method === "POST") {
        if (!insightService) throw new HttpError(400, "Insights service is not configured");
        const body = await readJson(req);
        const nodeIds = asStringArray(body.node_ids, "node_ids");
        try {
          const draft = await insightService.draftInsight(nodeIds);
          return json({ draft });
        } catch (err) {
          if (err instanceof InsightValidationError) throw new HttpError(400, err.message);
          throw new HttpError(502, `Draft insight failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const insightPromoteMatch = /^\/api\/insights\/([^/]+)\/promote$/.exec(path);
      if (insightPromoteMatch && method === "POST") {
        if (!insightService) throw new HttpError(400, "Insights service is not configured");
        const id = decodeRouteParam(insightPromoteMatch[1] ?? "");
        const body = await readJson(req);
        let title: string | undefined;
        if (body.title !== undefined) {
          if (typeof body.title !== "string") throw new HttpError(400, "title must be a string");
          title = body.title;
        }
        let nodeBody: string | undefined;
        if (body.body !== undefined) {
          if (typeof body.body !== "string") throw new HttpError(400, "body must be a string");
          nodeBody = body.body;
        }
        try {
          const result = insightService.promoteHypothesis(id, {
            ...(title !== undefined ? { title } : {}),
            ...(nodeBody !== undefined ? { body: nodeBody } : {}),
          });
          return json({ ...result, graph: graphWithResearch() }, result.reused ? 200 : 201);
        } catch (err) {
          if (err instanceof InsightNotFoundError) throw new HttpError(404, err.message);
          if (err instanceof InsightValidationError) throw new HttpError(400, err.message);
          throw err;
        }
      }

      const insightMatch = /^\/api\/insights\/([^/]+)$/.exec(path);
      if (insightMatch) {
        const id = decodeRouteParam(insightMatch[1] ?? "");
        if (method === "PATCH") {
          const body = await readJson(req);
          const patch: {
            title?: string;
            narrative?: string;
            hypothesis?: string;
            node_ids?: string[];
            status?: InsightStatus;
          } = {};
          if (body.title !== undefined) {
            if (typeof body.title !== "string") throw new HttpError(400, "title must be a string");
            patch.title = body.title;
          }
          if (body.narrative !== undefined) patch.narrative = asString(body.narrative, "narrative");
          if (body.hypothesis !== undefined) {
            if (typeof body.hypothesis !== "string") throw new HttpError(400, "hypothesis must be a string");
            patch.hypothesis = body.hypothesis;
          }
          if (body.node_ids !== undefined) patch.node_ids = asStringArray(body.node_ids, "node_ids");
          if (body.status !== undefined) {
            if (body.status !== "suggested" && body.status !== "saved" && body.status !== "dismissed") {
              throw new HttpError(400, "status must be suggested, saved, or dismissed");
            }
            patch.status = body.status;
          }
          if (Object.keys(patch).length === 0) throw new HttpError(400, "No updatable fields provided");
          let insight;
          try {
            insight = store.updateInsight(id, patch);
          } catch (err) {
            throw new HttpError(400, err instanceof Error ? err.message : "Could not update insight");
          }
          if (insight === null) throw new HttpError(404, "Insight not found");
          store.writeSnapshot("user", `Updated insight: ${(insight.title || insight.narrative).slice(0, 60)}`);
          return json({ insight, graph: graphWithResearch() });
        }

        if (method === "DELETE") {
          const insight = store.dismissInsight(id);
          if (insight === null) throw new HttpError(404, "Insight not found");
          store.writeSnapshot("user", `Dismissed insight: ${(insight.title || insight.narrative).slice(0, 60)}`);
          return json({ insight, graph: graphWithResearch() });
        }
      }

      if (path === "/api/suggestions" && method === "GET") {
        const rawStatus = url.searchParams.get("status");
        if (rawStatus !== null && rawStatus !== "pending" && rawStatus !== "accepted" && rawStatus !== "rejected") {
          throw new HttpError(400, "status must be pending, accepted, or rejected");
        }
        const insightId = url.searchParams.get("insight_id");
        const nodeId = url.searchParams.get("node_id");
        return json(
          store.listSuggestionsFiltered({
            ...(rawStatus !== null ? { status: rawStatus as SuggestionStatus } : {}),
            ...(insightId !== null && insightId.trim().length > 0 ? { insightId } : {}),
            ...(nodeId !== null && nodeId.trim().length > 0 ? { nodeId } : {}),
          }),
        );
      }

      if (path === "/api/suggestions/generate" && method === "POST") {
        if (!suggestionService) throw new HttpError(400, SUGGESTIONS_NOT_CONFIGURED_MESSAGE);
        const body = await readJson(req);
        let insightId: string | undefined;
        if (body.insight_id !== undefined && body.insight_id !== null) {
          insightId = asString(body.insight_id, "insight_id");
        }
        try {
          const result = await suggestionService.generateSuggestions(
            insightId !== undefined ? { insightId } : undefined,
          );
          return json({ ...result, graph: graphWithResearch() });
        } catch (err) {
          if (err instanceof SuggestionNotFoundError) throw new HttpError(404, err.message);
          if (err instanceof SuggestionValidationError) throw new HttpError(400, err.message);
          throw new HttpError(
            502,
            `Generate suggestions failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      const suggestionRespondMatch = /^\/api\/suggestions\/([^/]+)\/respond$/.exec(path);
      if (suggestionRespondMatch && method === "POST") {
        const id = decodeRouteParam(suggestionRespondMatch[1] ?? "");
        const body = await readJson(req);
        const status = body.status;
        if (status !== "accepted" && status !== "rejected") {
          throw new HttpError(400, "status must be accepted or rejected");
        }
        const rawReason = body.decision_reason;
        if (typeof rawReason !== "string" || rawReason.trim().length === 0) {
          throw new HttpError(
            400,
            "A short reason is required when accepting or rejecting a suggestion",
          );
        }
        const suggestion = store.respondToSuggestion(id, {
          status,
          decision_reason: rawReason.trim(),
        });
        if (suggestion === null) throw new HttpError(404, "Suggestion not found");
        const verb = suggestion.status === "accepted" ? "Accepted" : "Rejected";
        store.writeSnapshot("user", `${verb} suggestion: ${suggestion.title.slice(0, 60)}`);
        return json({ suggestion, graph: graphWithResearch() });
      }

      const suggestionPromoteMatch = /^\/api\/suggestions\/([^/]+)\/promote$/.exec(path);
      if (suggestionPromoteMatch && method === "POST") {
        if (!suggestionService) throw new HttpError(400, SUGGESTIONS_NOT_CONFIGURED_MESSAGE);
        const id = decodeRouteParam(suggestionPromoteMatch[1] ?? "");
        const body = await readJson(req);
        let title: string | undefined;
        if (body.title !== undefined) {
          if (typeof body.title !== "string") throw new HttpError(400, "title must be a string");
          title = body.title;
        }
        let nodeBody: string | undefined;
        if (body.body !== undefined) {
          if (typeof body.body !== "string") throw new HttpError(400, "body must be a string");
          nodeBody = body.body;
        }
        try {
          const result = suggestionService.promoteSuggestion(id, {
            ...(title !== undefined ? { title } : {}),
            ...(nodeBody !== undefined ? { body: nodeBody } : {}),
          });
          return json({ ...result, graph: graphWithResearch() }, result.reused ? 200 : 201);
        } catch (err) {
          if (err instanceof SuggestionNotFoundError) throw new HttpError(404, err.message);
          if (err instanceof SuggestionValidationError) throw new HttpError(400, err.message);
          throw err;
        }
      }

      const suggestionMatch = /^\/api\/suggestions\/([^/]+)$/.exec(path);
      if (suggestionMatch) {
        const id = decodeRouteParam(suggestionMatch[1] ?? "");
        if (method === "PATCH") {
          const body = await readJson(req);
          if (body.decision_reason === undefined) throw new HttpError(400, "No updatable fields provided");
          if (typeof body.decision_reason !== "string") {
            throw new HttpError(400, "decision_reason must be a string");
          }
          const decisionReason = body.decision_reason.trim();
          if (decisionReason.length === 0) {
            throw new HttpError(
              400,
              "A short reason is required when accepting or rejecting a suggestion",
            );
          }
          let suggestion;
          try {
            suggestion = store.updateSuggestion(id, { decision_reason: decisionReason });
          } catch (err) {
            throw new HttpError(400, err instanceof Error ? err.message : "Could not update suggestion");
          }
          if (suggestion === null) throw new HttpError(404, "Suggestion not found");
          store.writeSnapshot("user", `Updated suggestion: ${suggestion.title.slice(0, 60)}`);
          return json({ suggestion, graph: graphWithResearch() });
        }

        if (method === "DELETE") {
          const existing = store.getSuggestion(id);
          if (existing === null || !store.deleteSuggestion(id)) {
            throw new HttpError(404, "Suggestion not found");
          }
          store.writeSnapshot("user", `Deleted suggestion: ${existing.title.slice(0, 60)}`);
          return json({ ok: true, graph: graphWithResearch() });
        }
      }

      if (path === "/api/edges" && method === "POST") {
        const body = await readJson(req);
        const fromId = asString(body.from_node_id, "from_node_id");
        const toId = asString(body.to_node_id, "to_node_id");
        const relation = EdgeRelationSchema.safeParse(body.relation);
        if (!relation.success) throw new HttpError(400, "relation is invalid");
        const reason = body.reason === undefined ? "" : asString(body.reason, "reason");
        const strength = body.strength === undefined ? undefined : asEdgeStrength(body.strength);
        let edge;
        try {
          edge = store.createEdge({
            from_node_id: fromId,
            to_node_id: toId,
            relation: relation.data as EdgeRelation,
            reason,
            ...(strength !== undefined ? { strength } : {}),
          });
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : "Invalid edge");
        }
        store.writeSnapshot("user", `Created edge: ${edge.id}`);
        return json({ edge, graph: graphWithResearch() }, 201);
      }

      const edgeMatch = /^\/api\/edges\/([^/]+)$/.exec(path);
      if (edgeMatch) {
        const id = decodeURIComponent(edgeMatch[1] ?? "");
        if (method === "PATCH") {
          const body = await readJson(req);
          const patch: { strength?: EdgeStrength; relation?: EdgeRelation; reason?: string } = {};
          if (body.strength !== undefined) patch.strength = asEdgeStrength(body.strength);
          if (body.relation !== undefined) {
            const relation = EdgeRelationSchema.safeParse(body.relation);
            if (!relation.success) throw new HttpError(400, "relation is invalid");
            patch.relation = relation.data as EdgeRelation;
          }
          if (body.reason !== undefined) {
            if (typeof body.reason !== "string") throw new HttpError(400, "reason must be a string");
            patch.reason = body.reason;
          }
          if (Object.keys(patch).length === 0) throw new HttpError(400, "No updatable fields provided");
          let edge;
          try {
            edge = store.updateEdge(id, patch);
          } catch (err) {
            throw new HttpError(400, err instanceof Error ? err.message : "Invalid edge update");
          }
          if (edge === null) throw new HttpError(404, "Edge not found");
          store.writeSnapshot("user", `Updated edge: ${id}`);
          return json({ edge, graph: graphWithResearch() });
        }
        if (method === "DELETE") {
          if (!store.deleteEdge(id)) throw new HttpError(404, "Edge not found");
          store.writeSnapshot("user", `Deleted edge: ${id}`);
          return json({ ok: true, graph: graphWithResearch() });
        }
      }

      if (path === "/api/clusters" && method === "POST") {
        const body = await readJson(req);
        const title = asString(body.title, "title");
        const summary = asOptionalString(body.summary, "summary");
        const nodeIds = body.node_ids === undefined ? [] : asStringArray(body.node_ids, "node_ids");
        const cluster = store.createCluster({ title, summary, node_ids: nodeIds });
        // Cluster creation pulls its new members into an island before the snapshot is taken.
        if (nodeIds.length > 0) autoPullUnpinned(store);
        store.writeSnapshot("user", `Created cluster: ${title.slice(0, 60)}`);
        return json({ cluster, graph: graphWithResearch() }, 201);
      }

      const clusterResearchMatch = /^\/api\/clusters\/([^/]+)\/research$/.exec(path);
      if (clusterResearchMatch) {
        const id = decodeRouteParam(clusterResearchMatch[1] ?? "");
        if (method === "POST") {
          if (!researchService) throw new HttpError(400, NOT_CONFIGURED_MESSAGE);
          try {
            if (url.searchParams.get("async") === "1") {
              researchService.startClusterResearchAsync(id);
              return json({ started: true, graph: graphWithResearch() }, 202);
            }
            const result = await researchService.researchCluster(id);
            return json({
              brief: result.brief,
              added_sources: result.added_sources,
              graph: graphWithResearch(),
            });
          } catch (err) {
            if (err instanceof ResearchNotFoundError) throw new HttpError(404, err.message);
            if (err instanceof ResearchValidationError || err instanceof ResearchNotConfiguredError) {
              throw new HttpError(400, err.message);
            }
            throw new HttpError(
              502,
              `Research failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        if (method === "DELETE") {
          const body = await readJson(req);
          const removeSources =
            url.searchParams.get("removeSources") === "1" || body.remove_sources === true;
          const existing = store.getCluster(id);
          if (!existing) throw new HttpError(404, "Cluster not found");
          try {
            const result = store.dismissClusterResearch(id, removeSources);
            return json({
              cluster: result.cluster,
              archived_source_ids: result.archivedSourceIds,
              graph: graphWithResearch(),
            });
          } catch (err) {
            if (err instanceof Error && /not found/i.test(err.message)) {
              throw new HttpError(404, err.message);
            }
            throw err;
          }
        }
      }

      const clusterMatch = /^\/api\/clusters\/([^/]+)$/.exec(path);
      if (clusterMatch) {
        const id = decodeURIComponent(clusterMatch[1] ?? "");
        if (method === "PATCH") {
          const body = await readJson(req);
          const patch: Partial<Pick<Cluster, "title" | "summary" | "status">> = {};
          if (body.title !== undefined) patch.title = asString(body.title, "title");
          if (body.summary !== undefined) patch.summary = asOptionalString(body.summary, "summary");
          if (body.status !== undefined) {
            if (body.status !== "active" && body.status !== "archived") {
              throw new HttpError(400, "status must be active or archived");
            }
            patch.status = body.status;
          }
          if (Object.keys(patch).length === 0) throw new HttpError(400, "No updatable fields provided");
          const cluster = store.updateCluster(id, patch);
          if (cluster === null) throw new HttpError(404, "Cluster not found");
          store.writeSnapshot("user", `Updated cluster: ${id}`);
          return json({ cluster, graph: graphWithResearch() });
        }

        if (method === "DELETE") {
          const cluster = store.archiveCluster(id);
          if (cluster === null) throw new HttpError(404, "Cluster not found");
          store.writeSnapshot("user", `Archived cluster: ${id}`);
          return json({ cluster, graph: graphWithResearch() });
        }
      }

      const approveMatch = /^\/api\/proposals\/([^/]+)\/approve$/.exec(path);
      if (approveMatch && method === "POST") {
        const id = decodeURIComponent(approveMatch[1] ?? "");
        const proposal = store.getProposal(id);
        if (proposal === null) throw new HttpError(404, "Proposal not found");
        if (proposal.status !== "pending") throw new HttpError(409, "Proposal is not pending");

        const body = await readJson(req);
        const title = body.title === undefined ? undefined : asString(body.title, "title");
        try {
          // Cluster approvals auto-pull inside the approval transaction, before its snapshot.
          const result = store.approveProposal(id, title, { afterClusterMutation: () => autoPullUnpinned(store) });
          return json({ ...result, graph: graphWithResearch() });
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : "Proposal could not be approved");
        }
      }

      const rejectMatch = /^\/api\/proposals\/([^/]+)\/reject$/.exec(path);
      if (rejectMatch && method === "POST") {
        const id = decodeURIComponent(rejectMatch[1] ?? "");
        const proposal = store.rejectProposal(id);
        if (proposal === null) throw new HttpError(404, "Proposal not found");
        return json({ proposal });
      }

      if (path === "/api/organize" && method === "POST") {
        try {
          const result = await captureService.organizeBoard();
          return json(result);
        } catch (err) {
          throw new HttpError(502, `Organize failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (path === "/api/tweak" && method === "POST") {
        const body = await readJson(req);
        const instruction = asString(body.instruction, "instruction");
        try {
          const result = await captureService.applyTweak(instruction);
          return json(result);
        } catch (err) {
          throw new HttpError(502, `Tweak failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const restoreMatch = /^\/api\/snapshots\/([^/]+)\/restore$/.exec(path);
      if (restoreMatch && method === "POST") {
        const id = decodeURIComponent(restoreMatch[1] ?? "");
        try {
          const snapshot = store.restoreSnapshot(id);
          return json({ snapshot, graph: graphWithResearch() });
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("Snapshot not found")) {
            throw new HttpError(404, err.message);
          }
          throw new HttpError(500, err instanceof Error ? err.message : "Snapshot restore failed");
        }
      }

      throw new HttpError(404, "Not found");
    }

    const staticResponse = await serveStatic(staticDir, path);
    if (staticResponse) return staticResponse;
    throw new HttpError(404, "Not found");
  }

  const handler = async (req: Request): Promise<Response> => {
    try {
      return await handle(req);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error("Unhandled request error:", err);
      return json({ error: "Internal server error" }, 500);
    }
  };

  // Bun.serve accepts the plain function; app.fetch(...) keeps the handler testable directly.
  return Object.assign(handler, { fetch: handler });
}

export interface AppHandler {
  (req: Request): Promise<Response>;
  fetch(req: Request): Promise<Response>;
}
