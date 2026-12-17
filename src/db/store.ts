import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initSchema } from "./schema";
import type {
  Capture,
  CaptureSource,
  Cluster,
  Edge,
  EdgeRelation,
  EdgeStatus,
  EdgeStrength,
  GraphState,
  Insight,
  InsightOrigin,
  InsightStatus,
  MindNode,
  NodeKind,
  NodeStatus,
  Proposal,
  ProposalOp,
  ProposalStatus,
  ResearchBrief,
  ResearchCitation,
  ResearchSolution,
  SnapshotSummary,
  SourceMeta,
  Suggestion,
  SuggestionKind,
  SuggestionStatus,
  Task,
  TaskStatus,
} from "./types";

interface CaptureRow {
  id: string;
  created_at: string;
  source: string;
  raw_text: string;
}

interface ClusterRow {
  id: string;
  title: string;
  summary: string;
  status: string;
  research_json?: string | null;
  created_at: string;
  updated_at: string;
}

interface NodeRow {
  id: string;
  title: string;
  body: string;
  status: string;
  kind?: string;
  source_json?: string | null;
  research_json?: string | null;
  cluster_id: string | null;
  themes_json?: string;
  x: number;
  y: number;
  pinned: number;
  capture_ids_json: string;
  created_at: string;
  updated_at: string;
  last_revisited_at: string;
  meta_json: string;
}

interface EdgeRow {
  id: string;
  from_node_id: string;
  to_node_id: string;
  relation: string;
  reason: string;
  strength?: number;
  status: string;
  created_at: string;
}

interface ProposalRow {
  id: string;
  created_at: string;
  capture_id: string | null;
  op: string;
  payload_json: string;
  reason: string;
  status: string;
}

interface TaskRow {
  id: string;
  title: string;
  due_date: string | null;
  status: string;
  linked_node_ids_json: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  deleted_at: string | null;
}

interface InsightRow {
  id: string;
  title: string;
  narrative: string;
  hypothesis: string;
  node_ids_json: string;
  status: string;
  origin: string;
  promoted_node_id: string | null;
  created_at: string;
  updated_at: string;
}

interface SuggestionRow {
  id: string;
  kind: string;
  title: string;
  body: string;
  rationale: string;
  node_ids_json: string;
  insight_id: string | null;
  status: string;
  decision_reason: string | null;
  decided_at: string | null;
  promoted_node_id: string | null;
  created_at: string;
  updated_at: string;
}

interface SnapshotRow {
  id: string;
  created_at: string;
  actor: string;
  summary: string;
  state_blob: string;
}

interface DumpState {
  captures: Capture[];
  clusters: Cluster[];
  nodes: MindNode[];
  edges: Edge[];
  proposals: Proposal[];
  tasks: Task[];
  insights: Insight[];
  suggestions: Suggestion[];
}

export interface SnapshotDetail {
  snapshot: SnapshotSummary;
  state: {
    captures: Capture[];
    clusters: Cluster[];
    nodes: MindNode[];
    edges: Edge[];
    proposals: Proposal[];
    tasks: Task[];
    insights: Insight[];
    suggestions: Suggestion[];
  };
}

export interface CompactBoardSummary {
  clusters: Array<{ id: string; title: string; summary: string; node_ids: string[] }>;
  all_themes: string[];
  nodes: Array<{
    id: string;
    title: string;
    body: string;
    kind: NodeKind;
    source_url?: string;
    cluster_id: string | null;
    themes: string[];
    x: number;
    y: number;
    pinned: boolean;
  }>;
  edges: Array<{
    id: string;
    from_node_id: string;
    to_node_id: string;
    relation: EdgeRelation;
    reason: string;
    strength: EdgeStrength;
  }>;
}

const EDGE_RELATIONS: EdgeRelation[] = [
  "combines_with",
  "supports",
  "contradicts",
  "part_of",
  "same_pattern",
  "manual",
];

function parseJson<T>(value: string, fallback: T): T {
  try {
    const parsed: unknown = JSON.parse(value);
    return (parsed ?? fallback) as T;
  } catch {
    return fallback;
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function parseResearchBriefValue(value: unknown): ResearchBrief | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const status = record.status;
  if (status !== "ready" && status !== "skipped" && status !== "error") return null;
  if (typeof record.summary !== "string") return null;
  if (!Array.isArray(record.solutions) || !Array.isArray(record.citations)) return null;
  if (!isStringArray(record.queries)) return null;
  if (typeof record.generated_at !== "string") return null;
  if (!isStringArray(record.auto_added_source_ids)) return null;
  const error = record.error === undefined ? null : record.error;
  if (error !== null && typeof error !== "string") return null;

  const solutions: ResearchSolution[] = [];
  for (const item of record.solutions) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const solution = item as Record<string, unknown>;
    if (
      typeof solution.title !== "string" ||
      typeof solution.summary !== "string" ||
      typeof solution.tradeoffs !== "string" ||
      !isStringArray(solution.citation_urls)
    ) {
      return null;
    }
    solutions.push({
      title: solution.title,
      summary: solution.summary,
      tradeoffs: solution.tradeoffs,
      citation_urls: [...solution.citation_urls],
    });
  }

  const citations: ResearchCitation[] = [];
  for (const item of record.citations) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const citation = item as Record<string, unknown>;
    if (
      typeof citation.url !== "string" ||
      typeof citation.title !== "string" ||
      typeof citation.domain !== "string" ||
      (citation.node_id !== null && typeof citation.node_id !== "string") ||
      typeof citation.why_relevant !== "string"
    ) {
      return null;
    }
    citations.push({
      url: citation.url,
      title: citation.title,
      domain: citation.domain,
      node_id: citation.node_id,
      why_relevant: citation.why_relevant,
    });
  }

  return {
    status,
    summary: record.summary,
    solutions,
    citations,
    queries: [...record.queries],
    generated_at: record.generated_at,
    auto_added_source_ids: [...record.auto_added_source_ids],
    error,
  };
}

function parseResearchBrief(json: string | null | undefined): ResearchBrief | null {
  if (!json) return null;
  try {
    return parseResearchBriefValue(JSON.parse(json));
  } catch {
    return null;
  }
}

function serializeResearchBrief(research: ResearchBrief | null | undefined): string | null {
  if (research === null || research === undefined) return null;
  return JSON.stringify(research);
}

/**
 * Trim tags, drop empties, and deduplicate case-insensitively while keeping the first casing.
 * Keeps one canonical spelling per theme so tag filters and LLM reuse stay stable.
 */
export function normalizeThemes(themes: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of themes ?? []) {
    if (typeof raw !== "string") continue;
    const theme = raw.trim();
    if (theme.length === 0) continue;
    const key = theme.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(theme);
  }
  return normalized;
}

/** Coerces finite numeric strengths into the 1-3 scale, rounding with invalid values defaulting to 2. */
export function normalizeEdgeStrength(value: unknown): EdgeStrength {
  if (typeof value !== "number" || !Number.isFinite(value)) return 2;
  return Math.max(1, Math.min(3, Math.round(value))) as EdgeStrength;
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

/** Canonical key for source dedupe: trailing slashes and hash dropped, scheme/host case folded by URL. */
function normalizeSourceDedupUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl.trim());
    url.hash = "";
    const path = url.pathname.replace(/\/+$/, "");
    url.pathname = path.length === 0 ? "/" : path;
    return url.toString();
  } catch {
    return rawUrl.trim();
  }
}

export class MindStore {
  private readonly db: Database;
  private readonly backupDir?: string;

  constructor(dbPath: string, options?: { backupDir?: string }) {
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.backupDir = options?.backupDir;
    initSchema(this.db);
  }

  newId(prefix: string): string {
    return `${prefix}_${randomUUID().slice(0, 12)}`;
  }

  private now(): string {
    return new Date().toISOString();
  }

  private mapCapture(row: CaptureRow): Capture {
    return {
      id: row.id,
      created_at: row.created_at,
      source: row.source as CaptureSource,
      raw_text: row.raw_text,
    };
  }

  private mapCluster(row: ClusterRow): Cluster {
    return {
      id: row.id,
      title: row.title,
      summary: row.summary,
      status: row.status as "active" | "archived",
      research: parseResearchBrief(row.research_json),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private mapNode(row: NodeRow): MindNode {
    return {
      id: row.id,
      title: row.title,
      body: row.body,
      status: row.status as NodeStatus,
      kind: row.kind === "source" ? "source" : "idea",
      source: row.source_json ? parseJson<SourceMeta | null>(row.source_json, null) : null,
      research: parseResearchBrief(row.research_json),
      cluster_id: row.cluster_id,
      themes: normalizeThemes(parseJson<string[]>(row.themes_json ?? "[]", [])),
      x: row.x,
      y: row.y,
      pinned: row.pinned === 1,
      capture_ids: parseJson<string[]>(row.capture_ids_json, []),
      created_at: row.created_at,
      updated_at: row.updated_at,
      last_revisited_at: row.last_revisited_at,
      meta: parseJson<Record<string, unknown>>(row.meta_json, {}),
    };
  }

  private mapEdge(row: EdgeRow): Edge {
    return {
      id: row.id,
      from_node_id: row.from_node_id,
      to_node_id: row.to_node_id,
      relation: row.relation as EdgeRelation,
      reason: row.reason,
      strength: normalizeEdgeStrength(row.strength),
      status: row.status as EdgeStatus,
      created_at: row.created_at,
    };
  }

  private mapProposal(row: ProposalRow): Proposal {
    return {
      id: row.id,
      created_at: row.created_at,
      capture_id: row.capture_id,
      op: row.op as ProposalOp,
      payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
      reason: row.reason,
      status: row.status as ProposalStatus,
    };
  }

  private mapTask(row: TaskRow): Task {
    return {
      id: row.id,
      title: row.title,
      due_date: row.due_date,
      status: row.status as Task["status"],
      linked_node_ids: parseJson<string[]>(row.linked_node_ids_json, []),
      created_at: row.created_at,
      updated_at: row.updated_at,
      completed_at: row.completed_at,
      deleted_at: row.deleted_at,
    };
  }

  private mapInsight(row: InsightRow): Insight {
    const status: InsightStatus =
      row.status === "suggested" || row.status === "saved" || row.status === "dismissed"
        ? row.status
        : "saved";
    const origin: InsightOrigin = row.origin === "ai" || row.origin === "user" ? row.origin : "user";
    return {
      id: row.id,
      title: row.title,
      narrative: row.narrative,
      hypothesis: row.hypothesis,
      node_ids: parseJson<string[]>(row.node_ids_json, []),
      status,
      origin,
      promoted_node_id: row.promoted_node_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private mapSuggestion(row: SuggestionRow): Suggestion {
    const kind: SuggestionKind =
      row.kind === "question" ||
      row.kind === "idea" ||
      row.kind === "connection" ||
      row.kind === "experiment"
        ? row.kind
        : "question";
    const status: SuggestionStatus =
      row.status === "pending" || row.status === "accepted" || row.status === "rejected"
        ? row.status
        : "pending";
    return {
      id: row.id,
      kind,
      title: row.title,
      body: row.body,
      rationale: row.rationale ?? "",
      node_ids: parseJson<string[]>(row.node_ids_json, []),
      insight_id: row.insight_id ?? null,
      status,
      decision_reason: row.decision_reason ?? null,
      decided_at: row.decided_at ?? null,
      promoted_node_id: row.promoted_node_id ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private mapSnapshot(row: SnapshotRow): SnapshotSummary {
    return {
      id: row.id,
      created_at: row.created_at,
      actor: row.actor as SnapshotSummary["actor"],
      summary: row.summary,
    };
  }

  // ---- raw listing helpers (all rows, canonical, in creation order) ----

  private listCaptures(): Capture[] {
    const rows = this.db
      .query("SELECT * FROM captures ORDER BY created_at ASC, id ASC")
      .all() as CaptureRow[];
    return rows.map((row) => this.mapCapture(row));
  }

  private listClusters(): Cluster[] {
    const rows = this.db
      .query("SELECT * FROM clusters ORDER BY created_at ASC, id ASC")
      .all() as ClusterRow[];
    return rows.map((row) => this.mapCluster(row));
  }

  private listNodes(): MindNode[] {
    const rows = this.db
      .query("SELECT * FROM nodes ORDER BY created_at ASC, id ASC")
      .all() as NodeRow[];
    return rows.map((row) => this.mapNode(row));
  }

  private listEdges(): Edge[] {
    const rows = this.db
      .query("SELECT * FROM edges ORDER BY created_at ASC, id ASC")
      .all() as EdgeRow[];
    return rows.map((row) => this.mapEdge(row));
  }

  private listProposals(): Proposal[] {
    const rows = this.db
      .query("SELECT * FROM proposals ORDER BY created_at ASC, id ASC")
      .all() as ProposalRow[];
    return rows.map((row) => this.mapProposal(row));
  }

  private listTasks(): Task[] {
    const rows = this.db
      .query(
        `SELECT * FROM tasks
         ORDER BY CASE status
           WHEN 'todo' THEN 0
           WHEN 'done' THEN 1
           WHEN 'deleted' THEN 2
           ELSE 3
         END,
         created_at DESC, id DESC`,
      )
      .all() as TaskRow[];
    return rows.map((row) => this.mapTask(row));
  }

  private listInsightsAll(): Insight[] {
    const rows = this.db
      .query(
        `SELECT * FROM insights
         ORDER BY CASE status
           WHEN 'saved' THEN 0
           WHEN 'suggested' THEN 1
           WHEN 'dismissed' THEN 2
           ELSE 3
         END,
         updated_at DESC, id DESC`,
      )
      .all() as InsightRow[];
    return rows.map((row) => this.mapInsight(row));
  }

  private listSuggestionsAll(): Suggestion[] {
    const rows = this.db
      .query(
        `SELECT * FROM suggestions
         ORDER BY CASE status
           WHEN 'pending' THEN 0
           WHEN 'accepted' THEN 1
           WHEN 'rejected' THEN 2
           ELSE 3
         END,
         COALESCE(decided_at, updated_at) DESC, id DESC`,
      )
      .all() as SuggestionRow[];
    return rows.map((row) => this.mapSuggestion(row));
  }

  private getNodeRow(id: string): MindNode | null {
    const row = this.db.query("SELECT * FROM nodes WHERE id = ?").get(id) as NodeRow | null;
    return row ? this.mapNode(row) : null;
  }

  private getClusterRow(id: string): Cluster | null {
    const row = this.db.query("SELECT * FROM clusters WHERE id = ?").get(id) as ClusterRow | null;
    return row ? this.mapCluster(row) : null;
  }

  // ---- public reads ----

  getNode(id: string): MindNode | null {
    return this.getNodeRow(id);
  }

  getCluster(id: string): Cluster | null {
    return this.getClusterRow(id);
  }

  /** Active idea members of a cluster, oldest created first with insertion-order tie-break. */
  getClusterMemberIdeas(clusterId: string): MindNode[] {
    const rows = this.db
      .query(
        `SELECT * FROM nodes
         WHERE cluster_id = ? AND status = 'active' AND kind = 'idea'
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(clusterId) as NodeRow[];
    return rows.map((row) => this.mapNode(row));
  }

  getGraph(includeArchived = false): GraphState {
    const nodeWhere = includeArchived ? "" : "WHERE status = 'active'";
    const clusterWhere = includeArchived ? "" : "WHERE status = 'active'";
    // Visible edges must have both endpoints visible; otherwise archiving one endpoint leaves a dangling edge.
    const edgeQuery = includeArchived
      ? "SELECT * FROM edges ORDER BY created_at ASC, id ASC"
      : `SELECT * FROM edges
         WHERE status = 'active'
           AND from_node_id IN (SELECT id FROM nodes WHERE status = 'active')
           AND to_node_id IN (SELECT id FROM nodes WHERE status = 'active')
         ORDER BY created_at ASC, id ASC`;

    const nodes = (
      this.db.query(`SELECT * FROM nodes ${nodeWhere} ORDER BY created_at ASC, id ASC`).all() as NodeRow[]
    ).map((row) => this.mapNode(row));
    const clusters = (
      this.db
        .query(`SELECT * FROM clusters ${clusterWhere} ORDER BY created_at ASC, id ASC`)
        .all() as ClusterRow[]
    ).map((row) => this.mapCluster(row));
    const edges = (this.db.query(edgeQuery).all() as EdgeRow[]).map((row) => this.mapEdge(row));
    const proposals = (
      this.db
        .query("SELECT * FROM proposals WHERE status = 'pending' ORDER BY created_at ASC, id ASC")
        .all() as ProposalRow[]
    ).map((row) => this.mapProposal(row));

    const referencedCaptureIds = new Set<string>();
    for (const node of nodes) {
      for (const captureId of node.capture_ids) referencedCaptureIds.add(captureId);
    }
    const captures =
      referencedCaptureIds.size === 0
        ? []
        : (
            this.db
              .query(
                `SELECT * FROM captures WHERE id IN (${[...referencedCaptureIds].map(() => "?").join(",")}) ORDER BY created_at ASC, id ASC`,
              )
              .all(...referencedCaptureIds) as CaptureRow[]
          ).map((row) => this.mapCapture(row));

    return {
      nodes,
      clusters,
      edges,
      proposals,
      captures,
      snapshots: this.listSnapshots(50),
      tasks: this.listTasks(),
      insights: this.listInsightsFiltered({ includeDismissed: includeArchived }),
      suggestions: this.listSuggestionsFiltered(),
    };
  }

  getCompactBoardSummary(): CompactBoardSummary {
    const { nodes, clusters, edges } = this.getGraph(false);
    const allThemes = [...new Set(nodes.flatMap((node) => node.themes))].sort((a, b) => a.localeCompare(b));

    return {
      clusters: clusters.map((cluster) => ({
        id: cluster.id,
        title: cluster.title,
        summary: cluster.summary,
        node_ids: nodes.filter((node) => node.cluster_id === cluster.id).map((node) => node.id),
      })),
      all_themes: allThemes,
      nodes: nodes.map((node) => ({
        id: node.id,
        title: node.title,
        body: node.body,
        kind: node.kind,
        ...(node.source?.url ? { source_url: node.source.url } : {}),
        cluster_id: node.cluster_id,
        themes: node.themes,
        x: node.x,
        y: node.y,
        pinned: node.pinned,
      })),
      edges: edges.map((edge) => ({
        id: edge.id,
        from_node_id: edge.from_node_id,
        to_node_id: edge.to_node_id,
        relation: edge.relation,
        reason: edge.reason,
        strength: edge.strength,
      })),
    };
  }

  getExportJson(): { exported_at: string } & DumpState {
    return {
      exported_at: this.now(),
      captures: this.listCaptures(),
      clusters: this.listClusters(),
      nodes: this.listNodes(),
      edges: this.listEdges(),
      proposals: this.listProposals(),
      tasks: this.listTasks(),
      insights: this.listInsightsAll(),
      suggestions: this.listSuggestionsAll(),
    };
  }

  /**
   * Finds the active source node whose stored URL matches after normalizing trailing slash,
   * hash, and scheme/host case. Used to reuse an existing source card instead of duplicating it.
   */
  findActiveSourceByUrl(url: string): MindNode | null {
    const targetKey = normalizeSourceDedupUrl(url);
    const rows = this.db
      .query("SELECT * FROM nodes WHERE status = 'active' AND kind = 'source' ORDER BY created_at ASC, id ASC")
      .all() as NodeRow[];
    for (const row of rows) {
      const node = this.mapNode(row);
      if (node.source?.url && normalizeSourceDedupUrl(node.source.url) === targetKey) return node;
    }
    return null;
  }

  // ---- captures & nodes ----

  createCapture(input: { text: string; source: CaptureSource; captured_at?: string }): Capture {
    const capture: Capture = {
      id: this.newId("cap"),
      created_at: input.captured_at ?? this.now(),
      source: input.source,
      raw_text: input.text,
    };
    this.db.run(
      "INSERT INTO captures (id, created_at, source, raw_text) VALUES (?, ?, ?, ?)",
      [capture.id, capture.created_at, capture.source, capture.raw_text],
    );
    return capture;
  }

  createNode(input: {
    title: string;
    body: string;
    kind?: NodeKind;
    source?: SourceMeta | null;
    research?: ResearchBrief | null;
    cluster_id?: string | null;
    themes?: string[];
    x: number;
    y: number;
    pinned?: boolean;
    capture_ids?: string[];
    meta?: Record<string, unknown>;
  }): MindNode {
    const now = this.now();
    const node: MindNode = {
      id: this.newId("node"),
      title: input.title,
      body: input.body,
      status: "active",
      kind: input.kind ?? "idea",
      source: input.source ?? null,
      research: input.research ?? null,
      cluster_id: input.cluster_id ?? null,
      themes: normalizeThemes(input.themes),
      x: input.x,
      y: input.y,
      pinned: input.pinned ?? false,
      capture_ids: input.capture_ids ?? [],
      created_at: now,
      updated_at: now,
      last_revisited_at: now,
      meta: input.meta ?? {},
    };
    this.db.run(
      `INSERT INTO nodes (
        id, title, body, status, kind, source_json, research_json, cluster_id, themes_json, x, y, pinned,
        capture_ids_json, created_at, updated_at, last_revisited_at, meta_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        node.id,
        node.title,
        node.body,
        node.status,
        node.kind,
        node.source === null ? null : JSON.stringify(node.source),
        serializeResearchBrief(node.research),
        node.cluster_id,
        JSON.stringify(node.themes),
        node.x,
        node.y,
        node.pinned ? 1 : 0,
        JSON.stringify(node.capture_ids),
        node.created_at,
        node.updated_at,
        node.last_revisited_at,
        JSON.stringify(node.meta),
      ],
    );
    return node;
  }

  updateNode(
    id: string,
    patch: Partial<
      Pick<
        MindNode,
        "title" | "body" | "status" | "kind" | "source" | "research" | "cluster_id" | "themes" | "x" | "y" | "pinned" | "meta"
      >
    >,
  ): MindNode | null {
    const existing = this.getNodeRow(id);
    if (!existing) return null;

    const assignments: string[] = [];
    const params: Array<string | number | null> = [];

    if (patch.title !== undefined) {
      assignments.push("title = ?");
      params.push(patch.title);
    }
    if (patch.body !== undefined) {
      assignments.push("body = ?");
      params.push(patch.body);
    }
    if (patch.status !== undefined) {
      assignments.push("status = ?");
      params.push(patch.status);
    }
    if (patch.kind !== undefined) {
      assignments.push("kind = ?");
      params.push(patch.kind);
    }
    if (patch.source !== undefined) {
      assignments.push("source_json = ?");
      params.push(patch.source === null ? null : JSON.stringify(patch.source));
    }
    if (patch.research !== undefined) {
      assignments.push("research_json = ?");
      params.push(patch.research === null ? null : JSON.stringify(patch.research));
    }
    if (patch.cluster_id !== undefined) {
      assignments.push("cluster_id = ?");
      params.push(patch.cluster_id);
    }
    if (patch.themes !== undefined) {
      assignments.push("themes_json = ?");
      params.push(JSON.stringify(normalizeThemes(patch.themes)));
    }
    if (patch.x !== undefined) {
      assignments.push("x = ?");
      params.push(patch.x);
    }
    if (patch.y !== undefined) {
      assignments.push("y = ?");
      params.push(patch.y);
    }
    if (patch.pinned !== undefined) {
      assignments.push("pinned = ?");
      params.push(patch.pinned ? 1 : 0);
    }
    if (patch.meta !== undefined) {
      assignments.push("meta_json = ?");
      params.push(JSON.stringify(patch.meta));
    }

    const now = this.now();
    assignments.push("updated_at = ?");
    assignments.push("last_revisited_at = ?");
    params.push(now, now);
    params.push(id);

    this.db.run(`UPDATE nodes SET ${assignments.join(", ")} WHERE id = ?`, params);
    return this.getNodeRow(id);
  }

  archiveNode(id: string): MindNode | null {
    const existing = this.getNodeRow(id);
    if (!existing) return null;
    this.db.run("UPDATE nodes SET status = 'archived', updated_at = ? WHERE id = ?", [this.now(), id]);
    return this.getNodeRow(id);
  }

  setNodeSourceRead(id: string, read: boolean): MindNode | null {
    const existing = this.getNodeRow(id);
    if (!existing) return null;
    if (existing.kind !== "source") throw new Error(`Node is not a source: ${id}`);
    if (existing.source === null) return null;
    this.db.run("UPDATE nodes SET source_json = ?, updated_at = ? WHERE id = ?", [
      JSON.stringify({ ...existing.source, read }),
      this.now(),
      id,
    ]);
    return this.getNodeRow(id);
  }

  // ---- tasks ----

  private normalizeLinkedNodeIds(ids: readonly string[] | undefined): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const nodeId of ids ?? []) {
      if (seen.has(nodeId) || this.getNodeRow(nodeId) === null) continue;
      seen.add(nodeId);
      result.push(nodeId);
    }
    return result;
  }

  getTask(id: string): Task | null {
    const row = this.db.query("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | null;
    return row ? this.mapTask(row) : null;
  }

  listTasksFiltered(opts?: { status?: TaskStatus; nodeId?: string }): Task[] {
    return this.listTasks().filter((task) => {
      if (opts?.status !== undefined && task.status !== opts.status) return false;
      if (opts?.nodeId !== undefined && !task.linked_node_ids.includes(opts.nodeId)) return false;
      return true;
    });
  }

  createTask(input: { title: string; due_date?: string | null; linked_node_ids?: string[] }): Task {
    const title = input.title.trim();
    if (title.length === 0) throw new Error("Task title must not be empty");
    const now = this.now();
    const task: Task = {
      id: this.newId("task"),
      title,
      due_date: input.due_date ?? null,
      status: "todo",
      linked_node_ids: this.normalizeLinkedNodeIds(input.linked_node_ids),
      created_at: now,
      updated_at: now,
      completed_at: null,
      deleted_at: null,
    };
    this.db.run(
      `INSERT INTO tasks (
        id, title, due_date, status, linked_node_ids_json,
        created_at, updated_at, completed_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        task.id,
        task.title,
        task.due_date,
        task.status,
        JSON.stringify(task.linked_node_ids),
        task.created_at,
        task.updated_at,
        task.completed_at,
        task.deleted_at,
      ],
    );
    return task;
  }

  updateTask(
    id: string,
    patch: { title?: string; due_date?: string | null; status?: TaskStatus; linked_node_ids?: string[] },
  ): Task | null {
    const existing = this.getTask(id);
    if (existing === null) return null;

    const title = patch.title !== undefined ? patch.title.trim() : existing.title;
    if (title.length === 0) throw new Error("Task title must not be empty");
    const status = patch.status ?? existing.status;
    if (status !== "todo" && status !== "done" && status !== "deleted") {
      throw new Error(`Unknown task status: ${status}`);
    }
    const dueDate = patch.due_date !== undefined ? patch.due_date : existing.due_date;
    const linkedNodeIds =
      patch.linked_node_ids !== undefined
        ? this.normalizeLinkedNodeIds(patch.linked_node_ids)
        : existing.linked_node_ids;

    const now = this.now();
    let completedAt = existing.completed_at;
    if (status === "todo") completedAt = null;
    else if (status === "done") completedAt = existing.completed_at ?? now;

    let deletedAt = existing.deleted_at;
    if (status === "deleted") deletedAt = existing.deleted_at ?? now;
    else deletedAt = null;

    this.db.run(
      `UPDATE tasks SET
        title = ?, due_date = ?, status = ?, linked_node_ids_json = ?,
        updated_at = ?, completed_at = ?, deleted_at = ?
      WHERE id = ?`,
      [
        title,
        dueDate,
        status,
        JSON.stringify(linkedNodeIds),
        now,
        completedAt,
        deletedAt,
        id,
      ],
    );
    return this.getTask(id);
  }

  softDeleteTask(id: string): Task | null {
    return this.updateTask(id, { status: "deleted" });
  }

  // ---- insights ----

  getInsight(id: string): Insight | null {
    const row = this.db.query("SELECT * FROM insights WHERE id = ?").get(id) as InsightRow | null;
    return row ? this.mapInsight(row) : null;
  }

  listInsightsFiltered(opts?: {
    status?: InsightStatus;
    includeDismissed?: boolean;
    nodeId?: string;
  }): Insight[] {
    return this.listInsightsAll().filter((insight) => {
      if (opts?.status !== undefined) {
        if (insight.status !== opts.status) return false;
      } else if (!opts?.includeDismissed) {
        if (insight.status === "dismissed") return false;
      }
      if (opts?.nodeId !== undefined && !insight.node_ids.includes(opts.nodeId)) return false;
      return true;
    });
  }

  createInsight(input: {
    title?: string;
    narrative: string;
    hypothesis?: string;
    node_ids: string[];
    status?: InsightStatus;
    origin?: InsightOrigin;
    promoted_node_id?: string | null;
  }): Insight {
    const narrative = input.narrative.trim();
    if (narrative.length === 0) throw new Error("Insight narrative must not be empty");
    const nodeIds = this.normalizeLinkedNodeIds(input.node_ids);
    if (nodeIds.length < 2) throw new Error("Insight requires at least two existing nodes");
    const status = input.status ?? "saved";
    if (status !== "suggested" && status !== "saved" && status !== "dismissed") {
      throw new Error(`Unknown insight status: ${status}`);
    }
    const origin = input.origin ?? "user";
    if (origin !== "ai" && origin !== "user") {
      throw new Error(`Unknown insight origin: ${origin}`);
    }
    const promotedNodeId = input.promoted_node_id ?? null;
    if (promotedNodeId !== null && this.getNodeRow(promotedNodeId) === null) {
      throw new Error(`Node not found: ${promotedNodeId}`);
    }
    const now = this.now();
    const insight: Insight = {
      id: this.newId("ins"),
      title: (input.title ?? "").trim(),
      narrative,
      hypothesis: (input.hypothesis ?? "").trim(),
      node_ids: nodeIds,
      status,
      origin,
      promoted_node_id: promotedNodeId,
      created_at: now,
      updated_at: now,
    };
    this.db.run(
      `INSERT INTO insights (
        id, title, narrative, hypothesis, node_ids_json, status, origin, promoted_node_id,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        insight.id,
        insight.title,
        insight.narrative,
        insight.hypothesis,
        JSON.stringify(insight.node_ids),
        insight.status,
        insight.origin,
        insight.promoted_node_id,
        insight.created_at,
        insight.updated_at,
      ],
    );
    return insight;
  }

  updateInsight(
    id: string,
    patch: {
      title?: string;
      narrative?: string;
      hypothesis?: string;
      node_ids?: string[];
      status?: InsightStatus;
      promoted_node_id?: string | null;
    },
  ): Insight | null {
    const existing = this.getInsight(id);
    if (existing === null) return null;

    const assignments: string[] = [];
    const params: Array<string | number | null> = [];

    if (patch.title !== undefined) {
      assignments.push("title = ?");
      params.push(patch.title.trim());
    }
    if (patch.narrative !== undefined) {
      const narrative = patch.narrative.trim();
      if (narrative.length === 0) throw new Error("Insight narrative must not be empty");
      assignments.push("narrative = ?");
      params.push(narrative);
    }
    if (patch.hypothesis !== undefined) {
      assignments.push("hypothesis = ?");
      params.push(patch.hypothesis.trim());
    }
    if (patch.node_ids !== undefined) {
      const nodeIds = this.normalizeLinkedNodeIds(patch.node_ids);
      if (nodeIds.length < 2) throw new Error("Insight requires at least two existing nodes");
      assignments.push("node_ids_json = ?");
      params.push(JSON.stringify(nodeIds));
    }
    if (patch.status !== undefined) {
      if (patch.status !== "suggested" && patch.status !== "saved" && patch.status !== "dismissed") {
        throw new Error(`Unknown insight status: ${patch.status}`);
      }
      assignments.push("status = ?");
      params.push(patch.status);
    }
    if (patch.promoted_node_id !== undefined) {
      if (patch.promoted_node_id !== null && this.getNodeRow(patch.promoted_node_id) === null) {
        throw new Error(`Node not found: ${patch.promoted_node_id}`);
      }
      assignments.push("promoted_node_id = ?");
      params.push(patch.promoted_node_id);
    }

    const now = this.now();
    assignments.push("updated_at = ?");
    params.push(now, id);
    this.db.run(`UPDATE insights SET ${assignments.join(", ")} WHERE id = ?`, params);
    return this.getInsight(id);
  }

  dismissInsight(id: string): Insight | null {
    return this.updateInsight(id, { status: "dismissed" });
  }

  // ---- suggestions ----

  getSuggestion(id: string): Suggestion | null {
    const row = this.db.query("SELECT * FROM suggestions WHERE id = ?").get(id) as SuggestionRow | null;
    return row ? this.mapSuggestion(row) : null;
  }

  listSuggestionsFiltered(opts?: {
    status?: SuggestionStatus;
    insightId?: string;
    nodeId?: string;
  }): Suggestion[] {
    return this.listSuggestionsAll().filter((suggestion) => {
      if (opts?.status !== undefined && suggestion.status !== opts.status) return false;
      if (opts?.insightId !== undefined && suggestion.insight_id !== opts.insightId) return false;
      if (opts?.nodeId !== undefined && !suggestion.node_ids.includes(opts.nodeId)) return false;
      return true;
    });
  }

  listSuggestionFeedback(limit = 30): Array<{
    kind: SuggestionKind;
    title: string;
    body: string;
    status: "accepted" | "rejected";
    decision_reason: string;
    node_ids: string[];
    insight_id: string | null;
    decided_at: string | null;
  }> {
    const rows = this.db
      .query(
        `SELECT * FROM suggestions
         WHERE status IN ('accepted', 'rejected')
           AND decision_reason IS NOT NULL
           AND TRIM(decision_reason) <> ''
         ORDER BY COALESCE(decided_at, updated_at) DESC, id DESC
         LIMIT ?`,
      )
      .all(limit) as SuggestionRow[];
    return rows.map((row) => {
      const suggestion = this.mapSuggestion(row);
      return {
        kind: suggestion.kind,
        title: suggestion.title,
        body: suggestion.body,
        status: suggestion.status === "rejected" ? "rejected" : "accepted",
        decision_reason: suggestion.decision_reason ?? "",
        node_ids: suggestion.node_ids,
        insight_id: suggestion.insight_id,
        decided_at: suggestion.decided_at,
      };
    });
  }

  createSuggestion(input: {
    kind?: SuggestionKind;
    title: string;
    body: string;
    rationale?: string;
    node_ids?: string[];
    insight_id?: string | null;
    status?: SuggestionStatus;
    decision_reason?: string | null;
    decided_at?: string | null;
    promoted_node_id?: string | null;
  }): Suggestion {
    const title = input.title.trim();
    if (title.length === 0) throw new Error("Suggestion title must not be empty");
    const body = input.body.trim();
    if (body.length === 0) throw new Error("Suggestion body must not be empty");

    const kind = input.kind ?? "question";
    if (kind !== "question" && kind !== "idea" && kind !== "connection" && kind !== "experiment") {
      throw new Error(`Unknown suggestion kind: ${String(kind)}`);
    }
    const status = input.status ?? "pending";
    if (status !== "pending" && status !== "accepted" && status !== "rejected") {
      throw new Error(`Unknown suggestion status: ${String(status)}`);
    }

    let decisionReason: string | null =
      input.decision_reason === undefined || input.decision_reason === null
        ? null
        : input.decision_reason.trim();
    if (decisionReason !== null && decisionReason.length === 0) decisionReason = null;
    if (status !== "pending" && decisionReason === null) {
      throw new Error("Decision reason is required when accepting or rejecting a suggestion");
    }

    const insightId = input.insight_id ?? null;
    if (insightId !== null && this.getInsight(insightId) === null) {
      throw new Error(`Insight not found: ${insightId}`);
    }
    const promotedNodeId = input.promoted_node_id ?? null;
    if (promotedNodeId !== null && this.getNodeRow(promotedNodeId) === null) {
      throw new Error(`Node not found: ${promotedNodeId}`);
    }

    const now = this.now();
    const decidedAt =
      input.decided_at !== undefined ? input.decided_at : status === "pending" ? null : now;
    const suggestion: Suggestion = {
      id: this.newId("sug"),
      kind,
      title,
      body,
      rationale: (input.rationale ?? "").trim(),
      node_ids: this.normalizeLinkedNodeIds(input.node_ids),
      insight_id: insightId,
      status,
      decision_reason: decisionReason,
      decided_at: decidedAt,
      promoted_node_id: promotedNodeId,
      created_at: now,
      updated_at: now,
    };
    this.db.run(
      `INSERT INTO suggestions (
        id, kind, title, body, rationale, node_ids_json, insight_id, status,
        decision_reason, decided_at, promoted_node_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        suggestion.id,
        suggestion.kind,
        suggestion.title,
        suggestion.body,
        suggestion.rationale,
        JSON.stringify(suggestion.node_ids),
        suggestion.insight_id,
        suggestion.status,
        suggestion.decision_reason,
        suggestion.decided_at,
        suggestion.promoted_node_id,
        suggestion.created_at,
        suggestion.updated_at,
      ],
    );
    return suggestion;
  }

  respondToSuggestion(
    id: string,
    input: { status: "accepted" | "rejected"; decision_reason: string },
  ): Suggestion | null {
    const existing = this.getSuggestion(id);
    if (existing === null) return null;

    const decisionReason = input.decision_reason.trim();
    if (decisionReason.length === 0) {
      throw new Error("A short reason is required when accepting or rejecting a suggestion");
    }
    if (input.status !== "accepted" && input.status !== "rejected") {
      throw new Error(`Unknown suggestion status: ${String(input.status)}`);
    }

    const now = this.now();
    this.db.run(
      "UPDATE suggestions SET status = ?, decision_reason = ?, decided_at = ?, updated_at = ? WHERE id = ?",
      [input.status, decisionReason, now, now, id],
    );
    return this.getSuggestion(id);
  }

  updateSuggestion(
    id: string,
    patch: { decision_reason?: string; promoted_node_id?: string | null },
  ): Suggestion | null {
    const existing = this.getSuggestion(id);
    if (existing === null) return null;

    const assignments: string[] = [];
    const params: Array<string | null> = [];
    if (patch.decision_reason !== undefined) {
      const trimmed = patch.decision_reason.trim();
      if (
        (existing.status === "accepted" || existing.status === "rejected") &&
        trimmed.length === 0
      ) {
        throw new Error("Decision reason is required when accepting or rejecting a suggestion");
      }
      assignments.push("decision_reason = ?");
      params.push(trimmed.length === 0 ? null : trimmed);
    }
    if (patch.promoted_node_id !== undefined) {
      if (patch.promoted_node_id !== null && this.getNodeRow(patch.promoted_node_id) === null) {
        throw new Error(`Node not found: ${patch.promoted_node_id}`);
      }
      assignments.push("promoted_node_id = ?");
      params.push(patch.promoted_node_id);
    }

    assignments.push("updated_at = ?");
    params.push(this.now());
    params.push(id);
    this.db.run(`UPDATE suggestions SET ${assignments.join(", ")} WHERE id = ?`, params);
    return this.getSuggestion(id);
  }

  deleteSuggestion(id: string): boolean {
    const result = this.db.run("DELETE FROM suggestions WHERE id = ?", [id]);
    return result.changes > 0;
  }

  // ---- clusters ----

  createCluster(input: {
    title: string;
    summary?: string;
    node_ids?: string[];
    research?: ResearchBrief | null;
  }): Cluster {
    const assignmentIds = input.node_ids ?? [];
    const nodeIds = assignmentIds.filter((nodeId) => this.getNodeRow(nodeId) !== null);
    const now = this.now();
    const cluster: Cluster = {
      id: this.newId("clu"),
      title: input.title,
      summary: input.summary ?? "",
      status: "active",
      research: input.research ?? null,
      created_at: now,
      updated_at: now,
    };
    this.db.run(
      "INSERT INTO clusters (id, title, summary, status, research_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [
        cluster.id,
        cluster.title,
        cluster.summary,
        cluster.status,
        serializeResearchBrief(cluster.research),
        cluster.created_at,
        cluster.updated_at,
      ],
    );
    if (nodeIds.length > 0) {
      this.db.run(
        `UPDATE nodes SET cluster_id = ?, updated_at = ? WHERE id IN (${nodeIds.map(() => "?").join(",")})`,
        [cluster.id, now, ...nodeIds],
      );
    }
    return cluster;
  }

  updateCluster(
    id: string,
    patch: Partial<Pick<Cluster, "title" | "summary" | "status" | "research">>,
  ): Cluster | null {
    const existing = this.getClusterRow(id);
    if (!existing) return null;

    const assignments: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.title !== undefined) {
      assignments.push("title = ?");
      params.push(patch.title);
    }
    if (patch.summary !== undefined) {
      assignments.push("summary = ?");
      params.push(patch.summary);
    }
    if (patch.status !== undefined) {
      assignments.push("status = ?");
      params.push(patch.status);
    }
    if (patch.research !== undefined) {
      assignments.push("research_json = ?");
      params.push(patch.research === null ? null : JSON.stringify(patch.research));
    }
    assignments.push("updated_at = ?");
    params.push(this.now());
    params.push(id);
    this.db.run(`UPDATE clusters SET ${assignments.join(", ")} WHERE id = ?`, params);
    return this.getClusterRow(id);
  }

  archiveCluster(id: string): Cluster | null {
    if (this.getClusterRow(id) === null) return null;
    const run = this.db.transaction(() => {
      this.db.run("UPDATE clusters SET status = 'archived', updated_at = ? WHERE id = ?", [this.now(), id]);
      this.db.run("UPDATE nodes SET cluster_id = NULL, updated_at = ? WHERE cluster_id = ?", [this.now(), id]);
    });
    run();
    return this.getClusterRow(id);
  }

  // ---- edges ----

  createEdge(input: {
    from_node_id: string;
    to_node_id: string;
    relation: EdgeRelation;
    reason?: string;
    strength?: EdgeStrength;
  }): Edge {
    if (input.from_node_id === input.to_node_id) {
      throw new Error("Cannot create a self-loop edge");
    }
    if (!EDGE_RELATIONS.includes(input.relation)) {
      throw new Error(`Unknown edge relation: ${input.relation}`);
    }
    if (this.getNodeRow(input.from_node_id) === null) {
      throw new Error(`Node not found: ${input.from_node_id}`);
    }
    if (this.getNodeRow(input.to_node_id) === null) {
      throw new Error(`Node not found: ${input.to_node_id}`);
    }

    const duplicate = this.db
      .query(
        "SELECT * FROM edges WHERE from_node_id = ? AND to_node_id = ? AND relation = ? AND status = 'active' LIMIT 1",
      )
      .get(input.from_node_id, input.to_node_id, input.relation) as EdgeRow | null;
    const normalizedStrength = normalizeEdgeStrength(input.strength);
    if (duplicate) {
      const existing = this.mapEdge(duplicate);
      if (input.strength !== undefined && normalizedStrength > existing.strength) {
        this.db.run("UPDATE edges SET strength = ? WHERE id = ?", [normalizedStrength, duplicate.id]);
        return { ...existing, strength: normalizedStrength };
      }
      return existing;
    }

    const edge: Edge = {
      id: this.newId("edge"),
      from_node_id: input.from_node_id,
      to_node_id: input.to_node_id,
      relation: input.relation,
      reason: input.reason ?? "",
      strength: normalizedStrength,
      status: "active",
      created_at: this.now(),
    };
    this.db.run(
      "INSERT INTO edges (id, from_node_id, to_node_id, relation, reason, strength, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [
        edge.id,
        edge.from_node_id,
        edge.to_node_id,
        edge.relation,
        edge.reason,
        edge.strength,
        edge.status,
        edge.created_at,
      ],
    );
    return edge;
  }

  updateEdge(
    id: string,
    patch: { strength?: EdgeStrength; relation?: EdgeRelation; reason?: string },
  ): Edge | null {
    const row = this.db.query("SELECT * FROM edges WHERE id = ?").get(id) as EdgeRow | null;
    if (!row || row.status !== "active") return null;

    const assignments: string[] = [];
    const params: Array<string | number> = [];
    if (patch.strength !== undefined) {
      assignments.push("strength = ?");
      params.push(normalizeEdgeStrength(patch.strength));
    }
    if (patch.relation !== undefined) {
      if (!EDGE_RELATIONS.includes(patch.relation)) {
        throw new Error(`Unknown edge relation: ${patch.relation}`);
      }
      assignments.push("relation = ?");
      params.push(patch.relation);
    }
    if (patch.reason !== undefined) {
      assignments.push("reason = ?");
      params.push(patch.reason);
    }
    if (assignments.length > 0) {
      params.push(id);
      this.db.run(`UPDATE edges SET ${assignments.join(", ")} WHERE id = ?`, params);
    }
    const updated = this.db.query("SELECT * FROM edges WHERE id = ?").get(id) as EdgeRow | null;
    return updated ? this.mapEdge(updated) : null;
  }

  deleteEdge(id: string): boolean {
    const result = this.db.run("DELETE FROM edges WHERE id = ?", [id]);
    return result.changes > 0;
  }

  // ---- proposals ----

  createProposal(input: {
    capture_id?: string | null;
    op: ProposalOp;
    payload: Record<string, unknown>;
    reason: string;
  }): Proposal {
    const proposal: Proposal = {
      id: this.newId("prop"),
      created_at: this.now(),
      capture_id: input.capture_id ?? null,
      op: input.op,
      payload: input.payload,
      reason: input.reason,
      status: "pending",
    };
    this.db.run(
      "INSERT INTO proposals (id, created_at, capture_id, op, payload_json, reason, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [
        proposal.id,
        proposal.created_at,
        proposal.capture_id,
        proposal.op,
        JSON.stringify(proposal.payload),
        proposal.reason,
        proposal.status,
      ],
    );
    return proposal;
  }

  getProposal(id: string): Proposal | null {
    const row = this.db.query("SELECT * FROM proposals WHERE id = ?").get(id) as ProposalRow | null;
    return row ? this.mapProposal(row) : null;
  }

  approveProposal(
    id: string,
    overrideTitle?: string,
    opts?: { afterClusterMutation?: () => void },
  ): { proposal: Proposal; snapshot: SnapshotSummary } {
    const proposal = this.getProposal(id);
    if (!proposal) throw new Error(`Proposal not found: ${id}`);
    if (proposal.status !== "pending") throw new Error(`Proposal is not pending: ${id}`);

    const snapshotLabel = `Approved ${proposal.op}: ${proposal.reason.slice(0, 100)}`;
    let snapshot!: SnapshotSummary;

    const run = this.db.transaction(() => {
      switch (proposal.op) {
        case "merge_nodes":
          this.applyMergeNodes(proposal);
          break;
        case "create_cluster":
          this.applyCreateCluster(proposal, overrideTitle);
          // Runs before the snapshot so the approved layout lands in the same saved state.
          opts?.afterClusterMutation?.();
          break;
        case "add_to_cluster":
          this.applyAddToCluster(proposal);
          opts?.afterClusterMutation?.();
          break;
        case "reorg_layout":
          this.applyReorgLayout(proposal);
          break;
        default:
          throw new Error(`Unsupported proposal op: ${String(proposal.op)}`);
      }
      this.db.run("UPDATE proposals SET status = 'approved' WHERE id = ?", [id]);
      snapshot = this.writeSnapshot("llm_approved", snapshotLabel);
    });
    run();

    return { proposal: this.getProposal(id)!, snapshot };
  }

  private applyMergeNodes(proposal: Proposal): void {
    const payload = proposal.payload;
    const sourceIdsRaw = payload.source_node_ids;
    const sourceIds = Array.isArray(sourceIdsRaw)
      ? sourceIdsRaw.filter((value): value is string => typeof value === "string")
      : [];
    const targetTitle = typeof payload.target_title === "string" ? payload.target_title : "";
    const targetBody = typeof payload.target_body === "string" ? payload.target_body : "";

    const sources = sourceIds
      .map((nodeId) => this.getNodeRow(nodeId))
      .filter((node): node is MindNode => node !== null);
    if (sources.length === 0) {
      throw new Error("merge_nodes: no existing source nodes");
    }

    const survivor = sources[0];
    const absorbed = sources.slice(1);
    const absorbedIds = absorbed.map((node) => node.id);
    const unionCaptureIds = [...new Set(sources.flatMap((node) => node.capture_ids))];

    if (absorbedIds.length > 0) {
      const placeholders = absorbedIds.map(() => "?").join(",");
      const affected = this.db
        .query(
          `SELECT * FROM edges WHERE from_node_id IN (${placeholders}) OR to_node_id IN (${placeholders})`,
        )
        .all(...absorbedIds, ...absorbedIds) as EdgeRow[];

      for (const edge of affected) {
        // Edges are re-pointed onto the surviving node so the merged node keeps all connectivity.
        const newFrom = absorbedIds.includes(edge.from_node_id) ? survivor.id : edge.from_node_id;
        const newTo = absorbedIds.includes(edge.to_node_id) ? survivor.id : edge.to_node_id;
        if (newFrom === newTo) {
          this.db.run("DELETE FROM edges WHERE id = ?", [edge.id]);
        } else if (newFrom !== edge.from_node_id || newTo !== edge.to_node_id) {
          // Repointing only updates endpoints; the edge's strength stays intact.
          this.db.run("UPDATE edges SET from_node_id = ?, to_node_id = ? WHERE id = ?", [
            newFrom,
            newTo,
            edge.id,
          ]);
        }
      }

      // Collapse duplicates created by re-pointing (active edges only), keeping the earliest
      // edge while preserving the strongest strength among the folded copies.
      const affectedActive = this.db
        .query(
          `SELECT * FROM edges
           WHERE status = 'active' AND (from_node_id = ? OR to_node_id = ?)
           ORDER BY created_at ASC, id ASC`,
        )
        .all(survivor.id, survivor.id) as EdgeRow[];
      const duplicateGroups = new Map<string, EdgeRow[]>();
      for (const row of affectedActive) {
        const key = `${row.from_node_id}\u0000${row.to_node_id}\u0000${row.relation}`;
        const group = duplicateGroups.get(key) ?? [];
        group.push(row);
        duplicateGroups.set(key, group);
      }
      for (const group of duplicateGroups.values()) {
        if (group.length <= 1) continue;
        const keeper = group[0]!;
        const strongest = Math.max(...group.map((row) => normalizeEdgeStrength(row.strength)));
        if (strongest !== normalizeEdgeStrength(keeper.strength)) {
          this.db.run("UPDATE edges SET strength = ? WHERE id = ?", [strongest, keeper.id]);
        }
        for (const extra of group.slice(1)) {
          this.db.run("DELETE FROM edges WHERE id = ?", [extra.id]);
        }
      }

      const now = this.now();
      for (const task of this.listTasks()) {
        if (!task.linked_node_ids.some((nodeId) => absorbedIds.includes(nodeId))) continue;
        const repointed = [
          ...new Set(task.linked_node_ids.map((nodeId) => (absorbedIds.includes(nodeId) ? survivor.id : nodeId))),
        ];
        this.db.run("UPDATE tasks SET linked_node_ids_json = ?, updated_at = ? WHERE id = ?", [
          JSON.stringify(repointed),
          now,
          task.id,
        ]);
      }
      for (const insight of this.listInsightsAll()) {
        const touchesNodeIds = insight.node_ids.some((nodeId) => absorbedIds.includes(nodeId));
        const touchesPromoted =
          insight.promoted_node_id !== null && absorbedIds.includes(insight.promoted_node_id);
        if (!touchesNodeIds && !touchesPromoted) continue;
        const repointedNodeIds = [
          ...new Set(insight.node_ids.map((nodeId) => (absorbedIds.includes(nodeId) ? survivor.id : nodeId))),
        ];
        const repointedPromoted =
          insight.promoted_node_id !== null && absorbedIds.includes(insight.promoted_node_id)
            ? survivor.id
            : insight.promoted_node_id;
        this.db.run(
          "UPDATE insights SET node_ids_json = ?, promoted_node_id = ?, updated_at = ? WHERE id = ?",
          [JSON.stringify(repointedNodeIds), repointedPromoted, now, insight.id],
        );
      }
      for (const suggestion of this.listSuggestionsAll()) {
        const touchesNodeIds = suggestion.node_ids.some((nodeId) => absorbedIds.includes(nodeId));
        const touchesPromoted =
          suggestion.promoted_node_id !== null && absorbedIds.includes(suggestion.promoted_node_id);
        if (!touchesNodeIds && !touchesPromoted) continue;
        const repointedNodeIds = [
          ...new Set(suggestion.node_ids.map((nodeId) => (absorbedIds.includes(nodeId) ? survivor.id : nodeId))),
        ];
        const repointedPromoted =
          suggestion.promoted_node_id !== null && absorbedIds.includes(suggestion.promoted_node_id)
            ? survivor.id
            : suggestion.promoted_node_id;
        this.db.run(
          "UPDATE suggestions SET node_ids_json = ?, promoted_node_id = ?, updated_at = ? WHERE id = ?",
          [JSON.stringify(repointedNodeIds), repointedPromoted, now, suggestion.id],
        );
      }
      for (const node of absorbed) {
        this.db.run("UPDATE nodes SET status = 'archived', updated_at = ? WHERE id = ?", [now, node.id]);
      }
    }

    const now = this.now();
    let survivorResearch = survivor.research;
    if (survivorResearch === null) {
      const inherited = absorbed.find((node) => node.research !== null)?.research ?? null;
      if (inherited !== null) survivorResearch = inherited;
    }
    this.db.run(
      "UPDATE nodes SET title = ?, body = ?, capture_ids_json = ?, research_json = ?, updated_at = ?, last_revisited_at = ? WHERE id = ?",
      [
        targetTitle.length > 0 ? targetTitle : survivor.title,
        targetBody.length > 0 ? targetBody : survivor.body,
        JSON.stringify(unionCaptureIds),
        serializeResearchBrief(survivorResearch),
        now,
        now,
        survivor.id,
      ],
    );
  }

  private resolveNodeIds(raw: unknown): string[] {
    return Array.isArray(raw)
      ? raw.filter((value): value is string => typeof value === "string" && this.getNodeRow(value) !== null)
      : [];
  }

  private applyCreateCluster(proposal: Proposal, overrideTitle?: string): void {
    const payload = proposal.payload;
    const titleFromPayload = typeof payload.title === "string" ? payload.title.trim() : "";
    const title = overrideTitle && overrideTitle.trim().length > 0 ? overrideTitle.trim() : titleFromPayload;
    if (title.length === 0) throw new Error("create_cluster: missing title");
    const summary = typeof payload.summary === "string" ? payload.summary : "";
    const nodeIds = this.resolveNodeIds(payload.node_ids);
    this.createCluster({ title, summary, node_ids: nodeIds });
  }

  private applyAddToCluster(proposal: Proposal): void {
    const payload = proposal.payload;
    const clusterId = typeof payload.cluster_id === "string" ? payload.cluster_id : "";
    if (!clusterId || this.getClusterRow(clusterId) === null) {
      throw new Error(`add_to_cluster: cluster not found: ${clusterId}`);
    }
    const nodeIds = this.resolveNodeIds(payload.node_ids);
    if (nodeIds.length === 0) return;
    this.db.run(`UPDATE nodes SET cluster_id = ?, updated_at = ? WHERE id IN (${nodeIds.map(() => "?").join(",")})`, [
      clusterId,
      this.now(),
      ...nodeIds,
    ]);
  }

  private applyReorgLayout(proposal: Proposal): void {
    const payload = proposal.payload;
    const positions = Array.isArray(payload.positions) ? payload.positions : [];
    const now = this.now();
    for (const entry of positions) {
      if (typeof entry !== "object" || entry === null) continue;
      const position = entry as Record<string, unknown>;
      const nodeId = typeof position.node_id === "string" ? position.node_id : "";
      const x = typeof position.x === "number" ? position.x : NaN;
      const y = typeof position.y === "number" ? position.y : NaN;
      if (!nodeId || !Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (this.getNodeRow(nodeId) === null) continue;
      // User explicitly approved the layout, so coordinates move; pins stay a user-owned setting.
      this.db.run("UPDATE nodes SET x = ?, y = ?, updated_at = ?, last_revisited_at = ? WHERE id = ?", [
        x,
        y,
        now,
        now,
        nodeId,
      ]);
    }
  }

  rejectProposal(id: string): Proposal | null {
    if (this.getProposal(id) === null) return null;
    this.db.run("UPDATE proposals SET status = 'rejected' WHERE id = ?", [id]);
    return this.getProposal(id);
  }

  // ---- research brief dismissal ----

  dismissNodeResearch(
    nodeId: string,
    removeSources: boolean,
  ): { node: MindNode; archivedSourceIds: string[] } {
    let result!: { node: MindNode; archivedSourceIds: string[] };
    const run = this.db.transaction(() => {
      const existing = this.getNodeRow(nodeId);
      if (existing === null) throw new Error(`Node not found: ${nodeId}`);
      const autoIds = existing.research?.auto_added_source_ids ?? [];
      const updated = this.updateNode(nodeId, { research: null });
      if (updated === null) throw new Error(`Node not found: ${nodeId}`);

      const archivedSourceIds: string[] = [];
      if (removeSources) {
        for (const sourceId of autoIds) {
          const source = this.getNodeRow(sourceId);
          if (source !== null && source.status === "active" && source.kind === "source") {
            this.archiveNode(sourceId);
            archivedSourceIds.push(sourceId);
          }
        }
      }

      this.writeSnapshot("user", "Removed research brief");
      result = { node: updated, archivedSourceIds };
    });
    run();
    return result;
  }

  dismissClusterResearch(
    clusterId: string,
    removeSources: boolean,
  ): { cluster: Cluster; archivedSourceIds: string[] } {
    let result!: { cluster: Cluster; archivedSourceIds: string[] };
    const run = this.db.transaction(() => {
      const existing = this.getClusterRow(clusterId);
      if (existing === null) throw new Error(`Cluster not found: ${clusterId}`);
      const autoIds = existing.research?.auto_added_source_ids ?? [];
      const updated = this.updateCluster(clusterId, { research: null });
      if (updated === null) throw new Error(`Cluster not found: ${clusterId}`);

      const archivedSourceIds: string[] = [];
      if (removeSources) {
        for (const sourceId of autoIds) {
          const source = this.getNodeRow(sourceId);
          if (source !== null && source.status === "active" && source.kind === "source") {
            this.archiveNode(sourceId);
            archivedSourceIds.push(sourceId);
          }
        }
      }

      this.writeSnapshot("user", "Removed research brief");
      result = { cluster: updated, archivedSourceIds };
    });
    run();
    return result;
  }

  // ---- snapshots ----

  writeSnapshot(actor: SnapshotSummary["actor"], summary: string): SnapshotSummary {
    const state = this.getExportJson();
    const blob = JSON.stringify({
      captures: state.captures,
      clusters: state.clusters,
      nodes: state.nodes,
      edges: state.edges,
      proposals: state.proposals,
      tasks: state.tasks,
      insights: state.insights,
      suggestions: state.suggestions,
    });
    const snapshot: SnapshotSummary = {
      id: this.newId("snap"),
      created_at: state.exported_at,
      actor,
      summary,
    };
    this.db.run(
      "INSERT INTO snapshots (id, created_at, actor, summary, state_blob) VALUES (?, ?, ?, ?, ?)",
      [snapshot.id, snapshot.created_at, snapshot.actor, snapshot.summary, blob],
    );

    if (this.backupDir) {
      const dir = join(this.backupDir, "snapshots");
      mkdirSync(dir, { recursive: true });
      atomicWrite(join(dir, `${snapshot.id}.json`), blob);
      atomicWrite(join(this.backupDir, "latest.json"), blob);
    }

    return snapshot;
  }

  listSnapshots(limit = 50): SnapshotSummary[] {
    const rows = this.db
      // rowid is insertion order, so same-millisecond snapshots still list newest-first deterministically.
      .query("SELECT id, created_at, actor, summary FROM snapshots ORDER BY rowid DESC LIMIT ?")
      .all(limit) as SnapshotRow[];
    return rows.map((row) => this.mapSnapshot(row));
  }

  getSnapshotDetail(id: string): SnapshotDetail | null {
    const row = this.db
      .query("SELECT id, created_at, actor, summary, state_blob FROM snapshots WHERE id = ?")
      .get(id) as SnapshotRow | null;
    if (!row) return null;

    let rawState: Partial<DumpState>;
    try {
      const parsed: unknown = JSON.parse(row.state_blob);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
      rawState = parsed as Partial<DumpState>;
    } catch {
      return null;
    }

    const nodes: MindNode[] = (rawState.nodes ?? []).map((node) => ({
      id: node.id,
      title: node.title,
      body: node.body,
      status: node.status ?? "active",
      kind: node.kind === "source" ? "source" : "idea",
      source: node.source ?? null,
      research: parseResearchBriefValue(node.research),
      cluster_id: node.cluster_id ?? null,
      themes: normalizeThemes(node.themes),
      x: node.x,
      y: node.y,
      pinned: Boolean(node.pinned),
      capture_ids: Array.isArray(node.capture_ids) ? node.capture_ids : [],
      created_at: node.created_at,
      updated_at: node.updated_at,
      last_revisited_at: node.last_revisited_at ?? node.updated_at ?? node.created_at,
      meta: node.meta ?? {},
    }));
    const clusters: Cluster[] = (rawState.clusters ?? []).map((cluster) => ({
      id: cluster.id,
      title: cluster.title,
      summary: cluster.summary ?? "",
      status: cluster.status === "archived" ? "archived" : "active",
      research: parseResearchBriefValue(cluster.research),
      created_at: cluster.created_at,
      updated_at: cluster.updated_at,
    }));
    const tasks: Task[] = (rawState.tasks ?? []).map((task) => ({
      ...task,
      due_date: task.due_date ?? null,
      linked_node_ids: Array.isArray(task.linked_node_ids) ? task.linked_node_ids : [],
      completed_at: task.completed_at ?? null,
      deleted_at: task.deleted_at ?? null,
    }));
    const edges: Edge[] = (rawState.edges ?? []).map((edge) => ({
      id: edge.id,
      from_node_id: edge.from_node_id,
      to_node_id: edge.to_node_id,
      relation: edge.relation,
      reason: edge.reason ?? "",
      strength: normalizeEdgeStrength(edge.strength),
      status: edge.status === "rejected" ? "rejected" : "active",
      created_at: edge.created_at,
    }));
    const insights: Insight[] = (rawState.insights ?? []).map((insight) => ({
      id: insight.id,
      title: insight.title ?? "",
      narrative: insight.narrative ?? "",
      hypothesis: insight.hypothesis ?? "",
      node_ids: Array.isArray(insight.node_ids) ? insight.node_ids : [],
      status:
        insight.status === "suggested" || insight.status === "saved" || insight.status === "dismissed"
          ? insight.status
          : "saved",
      origin: insight.origin === "ai" || insight.origin === "user" ? insight.origin : "user",
      promoted_node_id: insight.promoted_node_id ?? null,
      created_at: insight.created_at ?? "",
      updated_at: insight.updated_at ?? "",
    }));
    const suggestions: Suggestion[] = (rawState.suggestions ?? []).map((suggestion) => ({
      id: suggestion.id,
      kind:
        suggestion.kind === "question" ||
        suggestion.kind === "idea" ||
        suggestion.kind === "connection" ||
        suggestion.kind === "experiment"
          ? suggestion.kind
          : "question",
      title: suggestion.title ?? "",
      body: suggestion.body ?? "",
      rationale: suggestion.rationale ?? "",
      node_ids: Array.isArray(suggestion.node_ids) ? suggestion.node_ids : [],
      insight_id: suggestion.insight_id ?? null,
      status:
        suggestion.status === "pending" ||
        suggestion.status === "accepted" ||
        suggestion.status === "rejected"
          ? suggestion.status
          : "pending",
      decision_reason: suggestion.decision_reason ?? null,
      decided_at: suggestion.decided_at ?? null,
      promoted_node_id: suggestion.promoted_node_id ?? null,
      created_at: suggestion.created_at ?? "",
      updated_at: suggestion.updated_at ?? "",
    }));

    return {
      snapshot: this.mapSnapshot(row),
      state: {
        captures: rawState.captures ?? [],
        clusters,
        nodes,
        edges,
        proposals: rawState.proposals ?? [],
        tasks,
        insights,
        suggestions,
      },
    };
  }

  private applyStateDump(state: Partial<DumpState>): void {
    this.db.run("DELETE FROM suggestions");
    this.db.run("DELETE FROM insights");
    this.db.run("DELETE FROM edges");
    this.db.run("DELETE FROM nodes");
    this.db.run("DELETE FROM proposals");
    this.db.run("DELETE FROM captures");
    this.db.run("DELETE FROM clusters");
    this.db.run("DELETE FROM tasks");

    for (const capture of state.captures ?? []) {
      this.db.run(
        "INSERT INTO captures (id, created_at, source, raw_text) VALUES (?, ?, ?, ?)",
        [capture.id, capture.created_at, capture.source, capture.raw_text],
      );
    }
    for (const cluster of state.clusters ?? []) {
      this.db.run(
        "INSERT INTO clusters (id, title, summary, status, research_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
          cluster.id,
          cluster.title,
          cluster.summary ?? "",
          cluster.status ?? "active",
          serializeResearchBrief(parseResearchBriefValue(cluster.research)),
          cluster.created_at,
          cluster.updated_at,
        ],
      );
    }
    for (const node of state.nodes ?? []) {
      this.db.run(
        `INSERT INTO nodes (
          id, title, body, status, kind, source_json, research_json, cluster_id, themes_json, x, y, pinned,
          capture_ids_json, created_at, updated_at, last_revisited_at, meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          node.id,
          node.title,
          node.body,
          node.status,
          // Legacy snapshots lack kind/source; ideas with no source metadata restore unchanged.
          node.kind === "source" ? "source" : "idea",
          node.source === null || node.source === undefined ? null : JSON.stringify(node.source),
          serializeResearchBrief(parseResearchBriefValue(node.research)),
          node.cluster_id,
          // Pre-theme snapshots have no themes field; those rows restore with an empty tag list.
          JSON.stringify(normalizeThemes(node.themes)),
          node.x,
          node.y,
          node.pinned ? 1 : 0,
          JSON.stringify(node.capture_ids),
          node.created_at,
          node.updated_at,
          node.last_revisited_at,
          JSON.stringify(node.meta),
        ],
      );
    }
    const restoredNodeIds = new Set((state.nodes ?? []).map((node) => node.id));
    const restoredInsightIds = new Set((state.insights ?? []).map((insight) => insight.id));
    for (const insight of state.insights ?? []) {
      const promotedNodeId =
        insight.promoted_node_id !== null &&
        insight.promoted_node_id !== undefined &&
        restoredNodeIds.has(insight.promoted_node_id)
          ? insight.promoted_node_id
          : null;
      const status =
        insight.status === "suggested" || insight.status === "saved" || insight.status === "dismissed"
          ? insight.status
          : "saved";
      const origin = insight.origin === "ai" || insight.origin === "user" ? insight.origin : "user";
      this.db.run(
        `INSERT INTO insights (
          id, title, narrative, hypothesis, node_ids_json, status, origin, promoted_node_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          insight.id,
          insight.title ?? "",
          insight.narrative ?? "",
          insight.hypothesis ?? "",
          JSON.stringify(Array.isArray(insight.node_ids) ? insight.node_ids : []),
          status,
          origin,
          promotedNodeId,
          insight.created_at,
          insight.updated_at,
        ],
      );
    }
    for (const suggestion of state.suggestions ?? []) {
      const insightId =
        suggestion.insight_id !== null &&
        suggestion.insight_id !== undefined &&
        restoredInsightIds.has(suggestion.insight_id)
          ? suggestion.insight_id
          : null;
      const promotedNodeId =
        suggestion.promoted_node_id !== null &&
        suggestion.promoted_node_id !== undefined &&
        restoredNodeIds.has(suggestion.promoted_node_id)
          ? suggestion.promoted_node_id
          : null;
      const kind =
        suggestion.kind === "question" ||
        suggestion.kind === "idea" ||
        suggestion.kind === "connection" ||
        suggestion.kind === "experiment"
          ? suggestion.kind
          : "question";
      const status =
        suggestion.status === "pending" ||
        suggestion.status === "accepted" ||
        suggestion.status === "rejected"
          ? suggestion.status
          : "pending";
      this.db.run(
        `INSERT INTO suggestions (
          id, kind, title, body, rationale, node_ids_json, insight_id, status,
          decision_reason, decided_at, promoted_node_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          suggestion.id,
          kind,
          suggestion.title ?? "",
          suggestion.body ?? "",
          suggestion.rationale ?? "",
          JSON.stringify(Array.isArray(suggestion.node_ids) ? suggestion.node_ids : []),
          insightId,
          status,
          suggestion.decision_reason ?? null,
          suggestion.decided_at ?? null,
          promotedNodeId,
          suggestion.created_at ?? "",
          suggestion.updated_at ?? "",
        ],
      );
    }
    for (const edge of state.edges ?? []) {
      this.db.run(
        "INSERT INTO edges (id, from_node_id, to_node_id, relation, reason, strength, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
          edge.id,
          edge.from_node_id,
          edge.to_node_id,
          edge.relation,
          edge.reason,
          normalizeEdgeStrength(edge.strength),
          edge.status,
          edge.created_at,
        ],
      );
    }
    for (const proposal of state.proposals ?? []) {
      this.db.run(
        "INSERT INTO proposals (id, created_at, capture_id, op, payload_json, reason, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
          proposal.id,
          proposal.created_at,
          proposal.capture_id,
          proposal.op,
          JSON.stringify(proposal.payload),
          proposal.reason,
          proposal.status,
        ],
      );
    }
    for (const task of state.tasks ?? []) {
      this.db.run(
        `INSERT INTO tasks (
          id, title, due_date, status, linked_node_ids_json,
          created_at, updated_at, completed_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          task.id,
          task.title,
          task.due_date,
          task.status,
          JSON.stringify(task.linked_node_ids),
          task.created_at,
          task.updated_at,
          task.completed_at,
          task.deleted_at,
        ],
      );
    }
  }

  restoreSnapshot(id: string): SnapshotSummary {
    const row = this.db
      .query("SELECT id, created_at, actor, summary, state_blob FROM snapshots WHERE id = ?")
      .get(id) as SnapshotRow | null;
    if (!row) throw new Error(`Snapshot not found: ${id}`);
    const state = JSON.parse(row.state_blob) as Partial<DumpState>;

    let restored!: SnapshotSummary;
    const run = this.db.transaction(() => {
      this.applyStateDump(state);
      restored = this.writeSnapshot("user", `Restored snapshot ${id}`);
    });
    run();
    return restored;
  }

  /**
   * Auto-recovers an empty local DB from `<backupDir>/latest.json` (e.g. if a node-local PVC is
   * recreated while NAS backups remain intact). Never overwrites a DB that already contains rows.
   */
  restoreFromBackupIfEmpty(): { restored: boolean; nodes: number; captures: number } {
    if (!this.backupDir) return { restored: false, nodes: 0, captures: 0 };
    const counts = this.db
      .query(
        "SELECT (SELECT COUNT(*) FROM nodes) AS nodes, (SELECT COUNT(*) FROM captures) AS captures, (SELECT COUNT(*) FROM clusters) AS clusters",
      )
      .get() as { nodes: number; captures: number; clusters: number };
    if (counts.nodes > 0 || counts.captures > 0 || counts.clusters > 0) {
      return { restored: false, nodes: counts.nodes, captures: counts.captures };
    }

    const latestPath = join(this.backupDir, "latest.json");
    if (!existsSync(latestPath)) return { restored: false, nodes: 0, captures: 0 };

    const state = JSON.parse(readFileSync(latestPath, "utf8")) as Partial<DumpState>;
    const nodeCount = state.nodes?.length ?? 0;
    const captureCount = state.captures?.length ?? 0;
    const clusterCount = state.clusters?.length ?? 0;
    if (nodeCount === 0 && captureCount === 0 && clusterCount === 0) {
      return { restored: false, nodes: 0, captures: 0 };
    }

    const run = this.db.transaction(() => {
      this.applyStateDump(state);
      this.writeSnapshot("user", "Auto-restored from backup latest.json");
    });
    run();
    return { restored: true, nodes: nodeCount, captures: captureCount };
  }

  /**
   * Writes a consistent binary SQLite snapshot via `VACUUM INTO` in local temp storage first,
   * then copies atomically into `backupDir` so SQLite never takes file locks directly on NFS.
   */
  writeSqliteBackup(): string | null {
    if (!this.backupDir) return null;
    const localTmp = join(tmpdir(), `mind-backup-${randomUUID().slice(0, 12)}.db`);
    const latestDest = join(this.backupDir, "mind-latest.db");
    const latestTmp = `${latestDest}.tmp`;
    const dailyDir = join(this.backupDir, "daily");
    const dayStamp = new Date().toISOString().slice(0, 10);
    const dailyDest = join(dailyDir, `mind-${dayStamp}.db`);
    const dailyTmp = `${dailyDest}.tmp`;

    try {
      this.db.run("VACUUM INTO ?", [localTmp]);
      mkdirSync(dailyDir, { recursive: true });
      copyFileSync(localTmp, latestTmp);
      renameSync(latestTmp, latestDest);
      copyFileSync(localTmp, dailyTmp);
      renameSync(dailyTmp, dailyDest);
      return latestDest;
    } finally {
      rmSync(localTmp, { force: true });
      rmSync(latestTmp, { force: true });
      rmSync(dailyTmp, { force: true });
    }
  }

  transaction<T>(fn: () => T): T {
    const run = this.db.transaction(fn);
    return run();
  }

  /** Lets callers skip opening a nested BEGIN when they already run inside a store transaction. */
  inTransaction(): boolean {
    return this.db.inTransaction;
  }

  close(): void {
    this.db.close();
  }
}
