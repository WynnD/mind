export type CaptureSource = "web" | "phone" | "watch";

export interface Capture {
  id: string;
  created_at: string;
  source: CaptureSource;
  raw_text: string;
}

export type NodeStatus = "active" | "archived";

export type NodeKind = "idea" | "source";

export interface SourceMeta {
  url: string;
  domain: string;
  site_name: string | null;
  description: string | null;
  image_url: string | null;
  favicon_url: string | null;
  extracted_text: string | null;
  fetched_at: string;
  fetch_error: string | null;
  read?: boolean;
  media_kind?: "url" | "image" | "pdf" | "audio" | "video" | "text";
  mime_type?: string | null;
  file_name?: string | null;
  size_bytes?: number | null;
}

export interface ResearchCitation {
  url: string;
  title: string;
  domain: string;
  node_id: string | null;
  why_relevant: string;
}

export interface ResearchSolution {
  title: string;
  summary: string;
  tradeoffs: string;
  citation_urls: string[];
}

export type ResearchStatus = "ready" | "skipped" | "error";

export interface ResearchBrief {
  status: ResearchStatus;
  summary: string;
  solutions: ResearchSolution[];
  citations: ResearchCitation[];
  queries: string[];
  generated_at: string;
  auto_added_source_ids: string[];
  error: string | null;
}

export interface MindNode {
  id: string;
  title: string;
  body: string;
  status: NodeStatus;
  kind: NodeKind;
  source: SourceMeta | null;
  research: ResearchBrief | null;
  cluster_id: string | null;
  themes: string[];
  x: number;
  y: number;
  pinned: boolean;
  capture_ids: string[];
  created_at: string;
  updated_at: string;
  last_revisited_at: string;
  meta: Record<string, unknown>;
}

export interface Cluster {
  id: string;
  title: string;
  summary: string;
  status: "active" | "archived";
  research: ResearchBrief | null;
  created_at: string;
  updated_at: string;
}

export type EdgeRelation =
  | "combines_with"
  | "supports"
  | "contradicts"
  | "part_of"
  | "same_pattern"
  | "manual";

export type EdgeStatus = "active" | "rejected";

export type EdgeStrength = 1 | 2 | 3;

export interface Edge {
  id: string;
  from_node_id: string;
  to_node_id: string;
  relation: EdgeRelation;
  reason: string;
  strength: EdgeStrength;
  status: EdgeStatus;
  created_at: string;
}

export type ProposalOp = "merge_nodes" | "create_cluster" | "add_to_cluster" | "reorg_layout";

export type ProposalStatus = "pending" | "approved" | "rejected";

export interface Proposal {
  id: string;
  created_at: string;
  capture_id: string | null;
  op: ProposalOp;
  payload: Record<string, unknown>;
  reason: string;
  status: ProposalStatus;
}

export type TaskStatus = "todo" | "done" | "deleted";

export interface Task {
  id: string;
  title: string;
  due_date: string | null;
  status: TaskStatus;
  linked_node_ids: string[];
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  deleted_at: string | null;
}

export type InsightStatus = "suggested" | "saved" | "dismissed";
export type InsightOrigin = "ai" | "user";

export interface Insight {
  id: string;
  title: string;
  narrative: string;
  hypothesis: string;
  node_ids: string[];
  status: InsightStatus;
  origin: InsightOrigin;
  promoted_node_id: string | null;
  created_at: string;
  updated_at: string;
}

export type SuggestionKind = "question" | "idea" | "connection" | "experiment";
export type SuggestionStatus = "pending" | "accepted" | "rejected";

export interface Suggestion {
  id: string;
  kind: SuggestionKind;
  title: string;
  body: string;
  rationale: string;
  node_ids: string[];
  insight_id: string | null;
  status: SuggestionStatus;
  decision_reason: string | null;
  decided_at: string | null;
  promoted_node_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface SnapshotSummary {
  id: string;
  created_at: string;
  actor: "user" | "llm_auto_add" | "llm_approved";
  summary: string;
}

export interface GraphState {
  nodes: MindNode[];
  clusters: Cluster[];
  edges: Edge[];
  proposals: Proposal[];
  captures: Capture[];
  snapshots: SnapshotSummary[];
  tasks: Task[];
  insights: Insight[];
  suggestions: Suggestion[];
  researching_ids?: string[];
  research_enabled?: boolean;
}
