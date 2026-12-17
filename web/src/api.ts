import type {
  Capture,
  CaptureSource,
  Cluster,
  Edge,
  EdgeRelation,
  EdgeStrength,
  GraphState,
  Insight,
  InsightOrigin,
  InsightStatus,
  MindNode,
  NodeKind,
  Proposal,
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
} from "../../src/db/types";

export type {
  Capture,
  Cluster,
  Edge,
  EdgeStrength,
  GraphState,
  Insight,
  InsightOrigin,
  InsightStatus,
  MindNode,
  NodeKind,
  Proposal,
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
};

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const isFormData = typeof FormData !== "undefined" && init?.body instanceof FormData;
  const response = await fetch(`/api${path}`, {
    ...init,
    credentials: "same-origin",
    headers: {
      ...(init?.body !== undefined && !isFormData ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });

  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const body: unknown = await response.json();
      if (typeof body === "object" && body !== null && typeof (body as Record<string, unknown>).error === "string") {
        message = (body as Record<string, unknown>).error as string;
      }
    } catch {
      // Non-JSON error body; keep the status-based message.
    }
    throw new ApiError(response.status, message);
  }

  return (await response.json()) as T;
}

function encoded(id: string): string {
  return encodeURIComponent(id);
}

// ---- response shapes ----

export interface GraphResponse extends GraphState {}

export interface CaptureResponse {
  capture: Capture;
  nodes: MindNode[];
  edges: Edge[];
  proposals: Proposal[];
  fallback: boolean;
  graph: GraphState;
}

export interface SourceResponse {
  capture?: Capture;
  node: MindNode;
  edges: Edge[];
  proposals: Proposal[];
  reused: boolean;
  fallback: boolean;
  graph: GraphState;
}

export interface NodeResponse {
  node: MindNode;
  graph: GraphState;
}

export interface ArchiveNodeResponse {
  node: MindNode;
  graph: GraphState;
}

export interface TaskResponse {
  task: Task;
  graph: GraphState;
}

export interface PositionsResponse {
  updated: number;
  graph: GraphState;
}

export interface EdgeResponse {
  edge: Edge;
  graph: GraphState;
}

export interface ClusterResponse {
  cluster: Cluster;
  graph: GraphState;
}

export interface ApproveResponse {
  proposal: Proposal;
  snapshot: SnapshotSummary;
  graph: GraphState;
}

export interface RejectResponse {
  proposal: Proposal;
}

export interface TweakResponse {
  summary: string;
  applied_count: number;
  proposals: Proposal[];
  graph: GraphState;
}

export interface OrganizeResponse {
  summary: string;
  created_clusters: number;
  assigned_count: number;
  tagged_count: number;
  refined_count?: number;
  proposals: Proposal[];
  graph: GraphState;
}

export interface RestoreResponse {
  snapshot: SnapshotSummary;
  graph: GraphState;
}

export interface ResearchResponse {
  brief: ResearchBrief | null;
  added_sources: MindNode[];
  graph: GraphState;
}

export interface ResearchStartResponse {
  started?: boolean;
  brief?: ResearchBrief | null;
  added_sources?: MindNode[];
  graph: GraphState;
}

export interface DismissNodeResearchResponse {
  node: MindNode;
  archived_source_ids: string[];
  graph: GraphState;
}

export interface DismissClusterResearchResponse {
  cluster: Cluster;
  archived_source_ids: string[];
  graph: GraphState;
}

export interface SnapshotDetailState {
  captures: Capture[];
  clusters: Cluster[];
  nodes: MindNode[];
  edges: Edge[];
  proposals: Proposal[];
  tasks: Task[];
  insights?: Insight[];
  suggestions?: Suggestion[];
}

export interface SnapshotDetailResponse {
  snapshot: SnapshotSummary;
  state: SnapshotDetailState;
}

export interface InsightResponse {
  insight: Insight;
  graph: GraphState;
}

export interface DiscoverInsightsResponse {
  summary: string;
  created: Insight[];
  skipped_duplicates: number;
  graph: GraphState;
}

export interface DraftInsightResponse {
  draft: {
    title: string;
    narrative: string;
    hypothesis: string;
    node_ids: string[];
  };
}

export interface PromoteInsightResponse {
  insight: Insight;
  node: MindNode;
  edges: Edge[];
  reused: boolean;
  graph: GraphState;
}

export interface GenerateSuggestionsResponse {
  summary: string;
  created: Suggestion[];
  skipped_duplicates: number;
  graph: GraphState;
}

export interface RespondSuggestionResponse {
  suggestion: Suggestion;
  graph: GraphState;
}

export interface UpdateSuggestionResponse {
  suggestion: Suggestion;
  graph: GraphState;
}

export interface PromoteSuggestionResponse {
  suggestion: Suggestion;
  node: MindNode;
  edges: Edge[];
  reused: boolean;
  graph: GraphState;
}

export interface DeleteSuggestionResponse {
  ok: boolean;
  graph: GraphState;
}

export interface AuthStatusResponse {
  auth_required: boolean;
  authenticated: boolean;
}

export type NodePatch = Partial<
  Pick<MindNode, "title" | "body" | "status" | "cluster_id" | "themes" | "x" | "y" | "pinned" | "meta">
> & { source_read?: boolean };

export type TaskPatch = Partial<Pick<Task, "title" | "due_date" | "status" | "linked_node_ids">>;

export interface NewTaskInput {
  title: string;
  due_date?: string | null;
  linked_node_ids?: string[];
}

export interface PositionInput {
  id: string;
  x: number;
  y: number;
  pinned?: boolean;
}

export interface NewNodeInput {
  title: string;
  body: string;
  cluster_id?: string | null;
  themes?: string[];
  x?: number;
  y?: number;
  pinned?: boolean;
}

export interface NewInsightInput {
  title?: string;
  narrative: string;
  hypothesis?: string;
  node_ids: string[];
  status?: "saved" | "suggested";
}

export type InsightPatch = Partial<Pick<Insight, "title" | "narrative" | "hypothesis" | "node_ids" | "status">>;

// ---- client ----

export function getAuthStatus(): Promise<AuthStatusResponse> {
  return request<AuthStatusResponse>("/auth/status");
}

export async function login(password: string): Promise<void> {
  await request<{ ok: boolean }>("/auth/login", {
    method: "POST",
    body: JSON.stringify({ password }),
  });
}

export async function logout(): Promise<void> {
  await request<{ ok: boolean }>("/auth/logout", { method: "POST" });
}

export function getGraph(includeArchived = false): Promise<GraphResponse> {
  return request<GraphResponse>(`/graph${includeArchived ? "?includeArchived=1" : ""}`);
}

export function captureThought(input: { text: string; source: CaptureSource }): Promise<CaptureResponse> {
  return request<CaptureResponse>("/capture", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function addSource(input: {
  url: string;
  note?: string;
  attach_to_node_id?: string;
}): Promise<SourceResponse> {
  return request<SourceResponse>("/sources", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function uploadMedia(input: {
  file: File;
  note?: string;
  attach_to_node_id?: string;
}): Promise<SourceResponse> {
  const form = new FormData();
  form.append("file", input.file);
  if (input.note !== undefined) form.append("note", input.note);
  if (input.attach_to_node_id !== undefined) form.append("attach_to_node_id", input.attach_to_node_id);
  return request<SourceResponse>("/media", {
    method: "POST",
    body: form,
  });
}

export function getSnapshotDetail(id: string): Promise<SnapshotDetailResponse> {
  return request<SnapshotDetailResponse>(`/snapshots/${encoded(id)}`);
}

export function createNode(input: NewNodeInput): Promise<NodeResponse> {
  return request<NodeResponse>("/nodes", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateNode(id: string, patch: NodePatch): Promise<NodeResponse> {
  return request<NodeResponse>(`/nodes/${encoded(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function archiveNode(id: string): Promise<ArchiveNodeResponse> {
  return request<ArchiveNodeResponse>(`/nodes/${encoded(id)}`, { method: "DELETE" });
}

export function researchNode(id: string): Promise<ResearchStartResponse> {
  return request<ResearchStartResponse>(`/nodes/${encoded(id)}/research?async=1`, { method: "POST" });
}

export function dismissNodeResearch(
  id: string,
  removeSources: boolean,
): Promise<DismissNodeResearchResponse> {
  return request<DismissNodeResearchResponse>(
    `/nodes/${encoded(id)}/research?removeSources=${removeSources ? "1" : "0"}`,
    { method: "DELETE" },
  );
}

export function createTask(input: NewTaskInput): Promise<TaskResponse> {
  return request<TaskResponse>("/tasks", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateTask(id: string, patch: TaskPatch): Promise<TaskResponse> {
  return request<TaskResponse>(`/tasks/${encoded(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function deleteTask(id: string): Promise<TaskResponse> {
  return request<TaskResponse>(`/tasks/${encoded(id)}`, { method: "DELETE" });
}

export function updatePositions(positions: PositionInput[]): Promise<PositionsResponse> {
  return request<PositionsResponse>("/nodes/positions", {
    method: "POST",
    body: JSON.stringify(positions),
  });
}

export function createEdge(input: {
  from_node_id: string;
  to_node_id: string;
  relation: EdgeRelation;
  reason?: string;
  strength?: EdgeStrength;
}): Promise<EdgeResponse> {
  return request<EdgeResponse>("/edges", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateEdge(
  id: string,
  patch: { strength?: EdgeStrength; relation?: EdgeRelation; reason?: string },
): Promise<EdgeResponse> {
  return request<EdgeResponse>(`/edges/${encoded(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function deleteEdge(id: string): Promise<{ ok: boolean; graph: GraphState }> {
  return request<{ ok: boolean; graph: GraphState }>(`/edges/${encoded(id)}`, { method: "DELETE" });
}

export function createCluster(input: {
  title: string;
  summary?: string;
  node_ids?: string[];
}): Promise<ClusterResponse> {
  return request<ClusterResponse>("/clusters", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateCluster(
  id: string,
  patch: Partial<Pick<Cluster, "title" | "summary" | "status">>,
): Promise<ClusterResponse> {
  return request<ClusterResponse>(`/clusters/${encoded(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function archiveCluster(id: string): Promise<ClusterResponse> {
  return request<ClusterResponse>(`/clusters/${encoded(id)}`, { method: "DELETE" });
}

export function researchCluster(id: string): Promise<ResearchStartResponse> {
  return request<ResearchStartResponse>(`/clusters/${encoded(id)}/research?async=1`, { method: "POST" });
}

export function dismissClusterResearch(
  id: string,
  removeSources: boolean,
): Promise<DismissClusterResearchResponse> {
  return request<DismissClusterResearchResponse>(
    `/clusters/${encoded(id)}/research?removeSources=${removeSources ? "1" : "0"}`,
    { method: "DELETE" },
  );
}

export function approveProposal(id: string, title?: string): Promise<ApproveResponse> {
  return request<ApproveResponse>(`/proposals/${encoded(id)}/approve`, {
    method: "POST",
    body: JSON.stringify(title === undefined ? {} : { title }),
  });
}

export function rejectProposal(id: string): Promise<RejectResponse> {
  return request<RejectResponse>(`/proposals/${encoded(id)}/reject`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function organizeBoard(): Promise<OrganizeResponse> {
  return request<OrganizeResponse>("/organize", {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function applyTweak(instruction: string): Promise<TweakResponse> {
  return request<TweakResponse>("/tweak", {
    method: "POST",
    body: JSON.stringify({ instruction }),
  });
}

export function restoreSnapshot(id: string): Promise<RestoreResponse> {
  return request<RestoreResponse>(`/snapshots/${encoded(id)}/restore`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function createInsight(input: NewInsightInput): Promise<InsightResponse> {
  return request<InsightResponse>("/insights", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateInsight(id: string, patch: InsightPatch): Promise<InsightResponse> {
  return request<InsightResponse>(`/insights/${encoded(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function dismissInsight(id: string): Promise<InsightResponse> {
  return request<InsightResponse>(`/insights/${encoded(id)}`, { method: "DELETE" });
}

export function discoverInsights(): Promise<DiscoverInsightsResponse> {
  return request<DiscoverInsightsResponse>("/insights/discover", {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function draftInsight(nodeIds: string[]): Promise<DraftInsightResponse> {
  return request<DraftInsightResponse>("/insights/draft", {
    method: "POST",
    body: JSON.stringify({ node_ids: nodeIds }),
  });
}

export function promoteInsight(
  id: string,
  input?: { title?: string; body?: string },
): Promise<PromoteInsightResponse> {
  return request<PromoteInsightResponse>(`/insights/${encoded(id)}/promote`, {
    method: "POST",
    body: JSON.stringify(input ?? {}),
  });
}

export function generateSuggestions(
  input?: { insight_id?: string },
): Promise<GenerateSuggestionsResponse> {
  return request<GenerateSuggestionsResponse>("/suggestions/generate", {
    method: "POST",
    body: JSON.stringify(input ?? {}),
  });
}

export function respondToSuggestion(
  id: string,
  input: { status: "accepted" | "rejected"; decision_reason: string },
): Promise<RespondSuggestionResponse> {
  return request<RespondSuggestionResponse>(`/suggestions/${encoded(id)}/respond`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateSuggestion(
  id: string,
  patch: { decision_reason: string },
): Promise<UpdateSuggestionResponse> {
  return request<UpdateSuggestionResponse>(`/suggestions/${encoded(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function promoteSuggestion(id: string): Promise<PromoteSuggestionResponse> {
  return request<PromoteSuggestionResponse>(`/suggestions/${encoded(id)}/promote`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function deleteSuggestion(id: string): Promise<DeleteSuggestionResponse> {
  return request<DeleteSuggestionResponse>(`/suggestions/${encoded(id)}`, { method: "DELETE" });
}
