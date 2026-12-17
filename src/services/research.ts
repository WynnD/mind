import type { MindStore } from "../db/store";
import type {
  Cluster,
  Edge,
  GraphState,
  MindNode,
  ResearchBrief,
  ResearchCitation,
  ResearchSolution,
  ResearchStatus,
  SourceMeta,
} from "../db/types";
import { NODE_GAP_X, NODE_GAP_Y, NODE_WIDTH, SOURCE_IMAGE_HEIGHT, estimateNodeHeight } from "../layout";
import type { LlmClient } from "../llm/client";
import { RESEARCH_PLAN_SYSTEM_PROMPT, RESEARCH_SYNTHESIS_SYSTEM_PROMPT } from "../llm/prompts";
import { ResearchPlanSchema, ResearchSynthesisSchema } from "../llm/schema";
import type { IngestResult } from "./capture";
import type { SearchClient, SearchResult } from "./searxng";
import { fetchUrlPreview, normalizeUrl, type UrlPreviewResult } from "./url-preview";

export class ResearchNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResearchNotFoundError";
  }
}

export class ResearchValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResearchValidationError";
  }
}

export class ResearchNotConfiguredError extends Error {
  constructor(message = "Research is not configured (SEARXNG_URL is not set)") {
    super(message);
    this.name = "ResearchNotConfiguredError";
  }
}

export interface ResearchResult {
  status: ResearchStatus;
  brief: ResearchBrief | null;
  added_sources: MindNode[];
}

export interface ResearchServiceHandle {
  isConfigured(): boolean;
  getActiveTargetIds(): string[];
  scheduleAutoResearch(result: IngestResult): string[];
  researchNode(nodeId: string, opts?: { trigger?: "auto" | "manual" }): Promise<ResearchResult>;
  researchCluster(clusterId: string): Promise<ResearchResult>;
  startNodeResearchAsync(nodeId: string): boolean;
  startClusterResearchAsync(clusterId: string): boolean;
}

export type ResearchService = ResearchServiceHandle;

export interface ResearchServiceDeps {
  fetchPreview?: typeof fetchUrlPreview;
}

interface FetchedCandidate {
  url: string;
  title: string;
  domain: string;
  preview: SourceMeta;
  excerpt: string;
  searchTitle: string;
  searchContent: string;
}

interface SelectedSource {
  candidate: FetchedCandidate;
  why_relevant: string;
}

type GroundedOutcome =
  | { status: "skipped"; manualSummary: string; logMessage: string }
  | { status: "ready"; summary: string; solutions: ResearchSolution[]; selected: SelectedSource[] };

interface PlacementObstacle {
  id: string;
  x: number;
  y: number;
  height: number;
}

const NO_SOURCES_SUMMARY = "No high-signal readable sources were found for this idea.";
const NO_HIGH_VALUE_SUMMARY = "Search results did not contain high-value sources for this idea.";

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Finds the nearest lattice slot around an anchor whose AABB is separated from every obstacle
 * using the board's horizontal and vertical gap constants. Deterministic and guaranteed to
 * terminate because the ring lattice eventually clears every finite obstacle set.
 */
function findNonOverlappingSlotNear(
  anchor: { x: number; y: number },
  height: number,
  obstacles: PlacementObstacle[],
): { x: number; y: number } {
  const stepX = NODE_WIDTH + NODE_GAP_X + 0.5;
  const stepY = SOURCE_IMAGE_HEIGHT + NODE_GAP_Y + 0.5;

  const separated = (x: number, y: number): boolean =>
    obstacles.every(
      (obstacle) =>
        Math.abs(x - obstacle.x) >= NODE_WIDTH + NODE_GAP_X ||
        Math.abs(y - obstacle.y) >= (height + obstacle.height) / 2 + NODE_GAP_Y,
    );

  for (let ring = 0; ; ring += 1) {
    const points: Array<{ i: number; j: number; distanceSq: number }> = [];
    for (let i = -ring; i <= ring; i += 1) {
      for (let j = -ring; j <= ring; j += 1) {
        if (Math.max(Math.abs(i), Math.abs(j)) !== ring) continue;
        const dx = i * stepX;
        const dy = j * stepY;
        points.push({ i, j, distanceSq: dx * dx + dy * dy });
      }
    }
    points.sort((first, second) => {
      if (first.distanceSq !== second.distanceSq) return first.distanceSq - second.distanceSq;
      const manhattanFirst = Math.abs(first.i) + Math.abs(first.j);
      const manhattanSecond = Math.abs(second.i) + Math.abs(second.j);
      if (manhattanFirst !== manhattanSecond) return manhattanFirst - manhattanSecond;
      if (first.i !== second.i) return first.i - second.i;
      return first.j - second.j;
    });
    for (const point of points) {
      const x = round2(anchor.x + point.i * stepX);
      const y = round2(anchor.y + point.j * stepY);
      if (separated(x, y)) return { x, y };
    }
  }
}

function toStringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function sourceMetaFromRecord(record: Record<string, unknown>, fallbackUrl: string): SourceMeta {
  const rawUrl = typeof record.url === "string" && record.url.trim().length > 0 ? record.url.trim() : fallbackUrl;
  let domain = typeof record.domain === "string" && record.domain.trim().length > 0 ? record.domain.trim() : "";
  if (domain.length === 0) {
    try {
      domain = new URL(rawUrl).hostname;
    } catch {
      domain = "";
    }
  }
  const fetchedAt =
    typeof record.fetched_at === "string" && record.fetched_at.trim().length > 0
      ? record.fetched_at
      : new Date().toISOString();
  return {
    url: rawUrl,
    domain,
    site_name: toStringOrNull(record.site_name),
    description: toStringOrNull(record.description),
    image_url: toStringOrNull(record.image_url),
    favicon_url: toStringOrNull(record.favicon_url),
    extracted_text: toStringOrNull(record.extracted_text),
    fetched_at: fetchedAt,
    fetch_error: toStringOrNull(record.fetch_error),
  };
}

function normalizePreviewResult(value: unknown, fallbackUrl: string): UrlPreviewResult | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const nestedSource = record.source;
  const sourceRecord =
    typeof nestedSource === "object" && nestedSource !== null && !Array.isArray(nestedSource)
      ? (nestedSource as Record<string, unknown>)
      : record;
  const source = sourceMetaFromRecord(sourceRecord, fallbackUrl);
  const rawTitle = typeof record.title === "string" ? record.title.trim() : "";
  const title = rawTitle.length > 0 ? rawTitle : source.domain.length > 0 ? source.domain : fallbackUrl;
  return { title, source };
}

function buildSourceBody(candidate: FetchedCandidate): string {
  const description = candidate.preview.description?.trim() ?? "";
  if (description.length > 0) return description.slice(0, 2000);
  const extracted = candidate.preview.extracted_text?.trim() ?? "";
  if (extracted.length > 0) return extracted.slice(0, 600);
  if (candidate.searchContent.trim().length > 0) return candidate.searchContent.trim().slice(0, 600);
  return candidate.title.trim().length > 0 ? candidate.title.trim() : candidate.url;
}

const LINKED_NEIGHBOR_LIMIT = 10;
const LINKED_NEIGHBOR_BODY_LIMIT = 280;
const CLUSTER_SIBLING_LIMIT = 8;
const CLUSTER_SIBLING_BODY_LIMIT = 240;
const SHARED_THEME_IDEA_LIMIT = 4;
const SHARED_THEME_BODY_LIMIT = 200;
const LINKED_SOURCE_LIMIT = 6;
const SOURCE_EXCERPT_LIMIT = 300;
const CLUSTER_MEMBER_BODY_LIMIT = 280;
const CROSS_CLUSTER_NEIGHBOR_LIMIT = 8;
const CROSS_CLUSTER_NEIGHBOR_BODY_LIMIT = 240;

function formatIdeaBody(idea: MindNode, bodyLimit: number, suffix = ""): string {
  return `- ${idea.title}${suffix}\n  Body: ${idea.body.slice(0, bodyLimit)}`;
}

function formatEdgeIdea(edge: Edge, idea: MindNode, bodyLimit: number): string {
  const reason = edge.reason.trim();
  const reasonPart = reason.length > 0 ? ` — reason: ${reason}` : "";
  return `- [${edge.relation}] ${idea.title}${reasonPart}\n  Body: ${idea.body.slice(0, bodyLimit)}`;
}

function formatSourceSummary(node: MindNode): string {
  const source = node.source;
  const description = source?.description?.trim() ?? "";
  const body = node.body.trim();
  const extracted = source?.extracted_text?.trim() ?? "";
  const excerpt = description.length > 0 ? description : body.length > 0 ? body : extracted;
  return `- ${node.title}\n  Domain: ${source?.domain ?? ""}\n  URL: ${source?.url ?? ""}\n  Excerpt: ${excerpt.slice(0, SOURCE_EXCERPT_LIMIT)}`;
}

function linkedIdeaNeighbors(nodeId: string, graph: GraphState): Array<{ edge: Edge; idea: MindNode }> {
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const neighbors: Array<{ edge: Edge; idea: MindNode }> = [];
  const seenNeighborIds = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.status !== "active") continue;
    let otherId: string | null = null;
    if (edge.from_node_id === nodeId && edge.to_node_id !== nodeId) {
      otherId = edge.to_node_id;
    } else if (edge.to_node_id === nodeId && edge.from_node_id !== nodeId) {
      otherId = edge.from_node_id;
    }
    if (otherId === null || seenNeighborIds.has(otherId)) continue;
    const otherNode = nodeById.get(otherId);
    if (!otherNode || otherNode.status !== "active" || otherNode.kind !== "idea") continue;
    seenNeighborIds.add(otherId);
    neighbors.push({ edge, idea: otherNode });
  }
  return neighbors;
}

function linkedSourceIdsForNodeIds(nodeIds: string[], graph: GraphState): Set<string> {
  const targetIds = new Set(nodeIds);
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const linkedIds = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.status !== "active") continue;
    let otherId: string | null = null;
    if (targetIds.has(edge.from_node_id) && !targetIds.has(edge.to_node_id)) {
      otherId = edge.to_node_id;
    } else if (targetIds.has(edge.to_node_id) && !targetIds.has(edge.from_node_id)) {
      otherId = edge.from_node_id;
    }
    if (otherId === null) continue;
    const otherNode = nodeById.get(otherId);
    if (!otherNode || otherNode.status !== "active" || otherNode.kind !== "source") continue;
    linkedIds.add(otherNode.id);
  }
  return linkedIds;
}

export function buildNodeResearchContext(node: MindNode, graph: GraphState): string {
  const sections: string[] = [];
  const targetLines = [`Title: ${node.title}`, `Body: ${node.body}`];
  if (node.themes.length > 0) targetLines.push(`Themes: ${node.themes.join(", ")}`);
  sections.push(`Target idea:\n${targetLines.join("\n")}`);

  const linkedNeighborEntries = linkedIdeaNeighbors(node.id, graph).slice(0, LINKED_NEIGHBOR_LIMIT);
  const linkedNeighborIds = new Set(linkedNeighborEntries.map((entry) => entry.idea.id));
  if (linkedNeighborEntries.length > 0) {
    sections.push(
      `Directly linked neighbor ideas:\n${linkedNeighborEntries
        .map((entry) => formatEdgeIdea(entry.edge, entry.idea, LINKED_NEIGHBOR_BODY_LIMIT))
        .join("\n")}`,
    );
  }

  const activeCluster =
    node.cluster_id === null
      ? null
      : graph.clusters.find((cluster) => cluster.id === node.cluster_id && cluster.status === "active") ?? null;
  const clusterSiblingIds = new Set<string>();
  if (activeCluster !== null) {
    const allSiblings = graph.nodes.filter(
      (candidate) =>
        candidate.status === "active" &&
        candidate.kind === "idea" &&
        candidate.id !== node.id &&
        candidate.cluster_id === node.cluster_id,
    );
    for (const sibling of allSiblings) clusterSiblingIds.add(sibling.id);
    const displaySiblings = allSiblings
      .filter((sibling) => !linkedNeighborIds.has(sibling.id))
      .slice(0, CLUSTER_SIBLING_LIMIT);
    const clusterLines = [`Title: ${activeCluster.title}`];
    if (activeCluster.summary.trim().length > 0) clusterLines.push(`Summary: ${activeCluster.summary}`);
    const siblingLines =
      displaySiblings.length > 0
        ? displaySiblings.map((sibling) => formatIdeaBody(sibling, CLUSTER_SIBLING_BODY_LIMIT)).join("\n")
        : "(none)";
    clusterLines.push(`Other cluster ideas:\n${siblingLines}`);
    sections.push(`Cluster context:\n${clusterLines.join("\n")}`);
  }

  const targetThemeKeys = new Set(node.themes.map((theme) => theme.toLowerCase()));
  if (targetThemeKeys.size > 0) {
    const relatedEntries: Array<{ idea: MindNode; sharedThemes: string[] }> = [];
    for (const candidate of graph.nodes) {
      if (candidate.status !== "active" || candidate.kind !== "idea") continue;
      if (
        candidate.id === node.id ||
        linkedNeighborIds.has(candidate.id) ||
        clusterSiblingIds.has(candidate.id)
      ) {
        continue;
      }
      const candidateThemeKeys = new Set(candidate.themes.map((theme) => theme.toLowerCase()));
      const sharedThemes: string[] = [];
      const seenShared = new Set<string>();
      for (const theme of node.themes) {
        const key = theme.toLowerCase();
        if (!candidateThemeKeys.has(key) || seenShared.has(key)) continue;
        seenShared.add(key);
        sharedThemes.push(theme);
      }
      if (sharedThemes.length === 0) continue;
      relatedEntries.push({ idea: candidate, sharedThemes });
      if (relatedEntries.length >= SHARED_THEME_IDEA_LIMIT) break;
    }
    if (relatedEntries.length > 0) {
      const relatedLines = relatedEntries
        .map(({ idea, sharedThemes }) =>
          formatIdeaBody(idea, SHARED_THEME_BODY_LIMIT, ` (shared themes: ${sharedThemes.join(", ")})`),
        )
        .join("\n");
      sections.push(`Related ideas sharing themes:\n${relatedLines}`);
    }
  }

  const directSourceIds = linkedSourceIdsForNodeIds([node.id], graph);
  const sourceNodes = graph.nodes
    .filter(
      (candidate) =>
        candidate.status === "active" &&
        candidate.kind === "source" &&
        (directSourceIds.has(candidate.id) ||
          (node.cluster_id !== null && candidate.cluster_id === node.cluster_id)),
    )
    .slice(0, LINKED_SOURCE_LIMIT);
  if (sourceNodes.length > 0) {
    sections.push(`Already-linked sources:\n${sourceNodes.map(formatSourceSummary).join("\n")}`);
  }

  return sections.join("\n\n");
}

export function buildClusterResearchContext(
  cluster: Cluster,
  memberIdeas: MindNode[],
  graph: GraphState,
): string {
  const sections: string[] = [];
  const activeMemberIdeas = memberIdeas.filter((idea) => idea.status === "active" && idea.kind === "idea");
  const memberIds = new Set(activeMemberIdeas.map((idea) => idea.id));

  const clusterLines = [`Title: ${cluster.title}`];
  if (cluster.summary.trim().length > 0) clusterLines.push(`Summary: ${cluster.summary}`);
  const memberLines =
    activeMemberIdeas.length > 0
      ? activeMemberIdeas
          .map((idea) => {
            const themesPart = idea.themes.length > 0 ? ` (themes: ${idea.themes.join(", ")})` : "";
            return formatIdeaBody(idea, CLUSTER_MEMBER_BODY_LIMIT, themesPart);
          })
          .join("\n")
      : "(no active member ideas)";
  clusterLines.push(`Active member ideas:\n${memberLines}`);
  sections.push(`Cluster:\n${clusterLines.join("\n")}`);

  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const crossClusterEntries: Array<{ edge: Edge; idea: MindNode }> = [];
  const seenNeighborIds = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.status !== "active") continue;
    let otherId: string | null = null;
    if (memberIds.has(edge.from_node_id) && !memberIds.has(edge.to_node_id)) {
      otherId = edge.to_node_id;
    } else if (memberIds.has(edge.to_node_id) && !memberIds.has(edge.from_node_id)) {
      otherId = edge.from_node_id;
    }
    if (otherId === null || seenNeighborIds.has(otherId)) continue;
    const otherNode = nodeById.get(otherId);
    if (!otherNode || otherNode.status !== "active" || otherNode.kind !== "idea") continue;
    if (memberIds.has(otherNode.id) || otherNode.cluster_id === cluster.id) continue;
    seenNeighborIds.add(otherNode.id);
    crossClusterEntries.push({ edge, idea: otherNode });
    if (crossClusterEntries.length >= CROSS_CLUSTER_NEIGHBOR_LIMIT) break;
  }
  if (crossClusterEntries.length > 0) {
    sections.push(
      `Cross-cluster linked neighbor ideas:\n${crossClusterEntries
        .map((entry) => formatEdgeIdea(entry.edge, entry.idea, CROSS_CLUSTER_NEIGHBOR_BODY_LIMIT))
        .join("\n")}`,
    );
  }

  const linkedSourceIds = linkedSourceIdsForNodeIds([...memberIds], graph);
  const sourceNodes = graph.nodes
    .filter(
      (candidate) =>
        candidate.status === "active" &&
        candidate.kind === "source" &&
        (candidate.cluster_id === cluster.id || linkedSourceIds.has(candidate.id)),
    )
    .slice(0, LINKED_SOURCE_LIMIT);
  if (sourceNodes.length > 0) {
    sections.push(`Already-linked sources:\n${sourceNodes.map(formatSourceSummary).join("\n")}`);
  }

  return sections.join("\n\n");
}

function buildPlanPrompt(context: string, forceResearch: boolean): string {
  return `${context}\n\nforce_research: ${forceResearch ? "true" : "false"}\n\nReturn ONLY a valid JSON object matching ResearchPlanSchema.`;
}

function buildSynthesisPrompt(context: string, candidates: FetchedCandidate[]): string {
  const pages = candidates.map((candidate) => ({
    url: candidate.url,
    title: candidate.title,
    domain: candidate.domain,
    excerpt: candidate.excerpt.slice(0, 2000),
  }));
  return `${context}\n\nFetched candidate pages (REAL URLs; cite only these verbatim):\n${JSON.stringify(pages)}\n\nReturn ONLY a valid JSON object matching ResearchSynthesisSchema.`;
}

function createResearchService(
  store: MindStore,
  llm: LlmClient,
  searchClient: SearchClient,
  deps?: ResearchServiceDeps,
): ResearchServiceHandle {
  const fetchPreview = deps?.fetchPreview ?? fetchUrlPreview;
  const inFlight = new Set<string>();
  const inFlightPromises = new Map<string, Promise<ResearchResult>>();

  function isConfigured(): boolean {
    return searchClient.isConfigured();
  }

  function getActiveTargetIds(): string[] {
    return [...inFlight];
  }

  function linkedSourceUrlsForNodeIds(nodeIds: string[], graph: GraphState): Set<string> {
    const targetIds = new Set(nodeIds);
    const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
    const linkedUrls = new Set<string>();
    for (const edge of graph.edges) {
      if (edge.status !== "active") continue;
      let otherId: string | null = null;
      if (targetIds.has(edge.from_node_id) && !targetIds.has(edge.to_node_id)) {
        otherId = edge.to_node_id;
      } else if (targetIds.has(edge.to_node_id) && !targetIds.has(edge.from_node_id)) {
        otherId = edge.from_node_id;
      }
      if (otherId === null) continue;
      const otherNode = nodeById.get(otherId);
      if (otherNode?.kind !== "source" || !otherNode.source?.url) continue;
      try {
        linkedUrls.add(normalizeUrl(otherNode.source.url));
      } catch {
        // Invalid stored source URL: ignore it rather than failing research.
      }
    }
    return linkedUrls;
  }

  async function gatherGroundedResearch(
    context: string,
    queries: string[],
    linkedUrls: Set<string>,
    trigger: "auto" | "manual",
  ): Promise<GroundedOutcome> {
    const rawResults: SearchResult[] = [];
    for (const query of queries) {
      const queryResults = await searchClient.search(query, { maxResults: 5 });
      rawResults.push(...queryResults);
    }

    const candidateUrls: string[] = [];
    const seenUrls = new Set<string>();
    const searchResultByUrl = new Map<string, SearchResult>();
    for (const result of rawResults) {
      const rawUrl = typeof result.url === "string" ? result.url.trim() : "";
      if (rawUrl.length === 0) continue;
      let normalized: string;
      try {
        normalized = normalizeUrl(rawUrl);
      } catch {
        continue;
      }
      if (seenUrls.has(normalized)) continue;
      seenUrls.add(normalized);
      if (linkedUrls.has(normalized)) continue;
      searchResultByUrl.set(normalized, result);
      candidateUrls.push(normalized);
      if (candidateUrls.length >= 5) break;
    }

    const previewSettled = await Promise.allSettled(candidateUrls.map((url) => fetchPreview(url)));
    const fetchedCandidates: FetchedCandidate[] = [];
    for (let index = 0; index < candidateUrls.length; index += 1) {
      const url = candidateUrls[index];
      const settled = previewSettled[index];
      if (!url || !settled || settled.status !== "fulfilled") continue;
      const preview = normalizePreviewResult(settled.value, url);
      if (preview === null) continue;
      const source = preview.source;
      if (source.fetch_error) continue;

      const extractedLength = source.extracted_text?.trim().length ?? 0;
      const descriptionLength = source.description?.trim().length ?? 0;
      if (extractedLength < 120 && descriptionLength < 60) continue;

      const searchResult = searchResultByUrl.get(url);
      const domain = source.domain.trim().length > 0 ? source.domain.trim() : new URL(url).hostname;
      const previewTitle = preview.title.trim();
      const searchTitle = typeof searchResult?.title === "string" ? searchResult.title.trim() : "";
      const title = previewTitle.length > 0 ? previewTitle : searchTitle.length > 0 ? searchTitle : domain;
      const extracted = source.extracted_text?.trim() ?? "";
      const description = source.description?.trim() ?? "";
      const excerpt = extracted.length >= 120 ? extracted : description.length > 0 ? description : extracted;

      fetchedCandidates.push({
        url,
        title,
        domain,
        preview: source,
        excerpt: excerpt.slice(0, 2000),
        searchTitle,
        searchContent: typeof searchResult?.content === "string" ? searchResult.content : "",
      });
    }

    if (fetchedCandidates.length === 0) {
      return {
        status: "skipped",
        manualSummary: NO_SOURCES_SUMMARY,
        logMessage: trigger === "auto" ? "no high-signal readable sources found" : "no usable candidates",
      };
    }

    const synthesisPrompt = buildSynthesisPrompt(context, fetchedCandidates);
    const rawSynthesis = await llm.chatJson(RESEARCH_SYNTHESIS_SYSTEM_PROMPT, synthesisPrompt, {
      tier: "thinking",
      maxTokens: 65536,
    });
    const parsedSynthesis: unknown = JSON.parse(rawSynthesis);
    const synthesis = ResearchSynthesisSchema.parse(parsedSynthesis);

    const candidateLookup = new Map<string, FetchedCandidate>();
    for (const candidate of fetchedCandidates) {
      candidateLookup.set(candidate.url, candidate);
      try {
        candidateLookup.set(normalizeUrl(candidate.url), candidate);
      } catch {
        // Candidate URLs are already normalized.
      }
      try {
        candidateLookup.set(normalizeUrl(candidate.preview.url), candidate);
      } catch {
        // Preview URL can be missing/invalid in injected previews.
      }
    }

    const resolveCandidate = (rawUrl: string): FetchedCandidate | null => {
      const trimmed = rawUrl.trim();
      const exact = candidateLookup.get(trimmed);
      if (exact !== undefined) return exact;
      try {
        return candidateLookup.get(normalizeUrl(trimmed)) ?? null;
      } catch {
        return null;
      }
    };

    const selected: SelectedSource[] = [];
    const selectedUrls = new Set<string>();
    for (const entry of synthesis.selected_sources) {
      if (selected.length >= 3) break;
      const candidate = resolveCandidate(entry.url);
      if (candidate === null || selectedUrls.has(candidate.url)) continue;
      selectedUrls.add(candidate.url);
      selected.push({ candidate, why_relevant: entry.why_relevant });
    }

    const solutions: ResearchSolution[] = synthesis.solutions.map((solution) => {
      const citationUrls: string[] = [];
      const seenCitations = new Set<string>();
      for (const rawUrl of solution.citation_urls) {
        const candidate = resolveCandidate(rawUrl);
        if (candidate === null || seenCitations.has(candidate.url)) continue;
        seenCitations.add(candidate.url);
        citationUrls.push(candidate.url);
        if (citationUrls.length >= 3) break;
      }
      return {
        title: solution.title,
        summary: solution.summary,
        tradeoffs: solution.tradeoffs,
        citation_urls: citationUrls,
      };
    });

    if (!synthesis.worth_adding || (selected.length === 0 && synthesis.solutions.length === 0)) {
      const manualSummary =
        synthesis.summary.trim().length > 0 ? synthesis.summary.trim() : NO_HIGH_VALUE_SUMMARY;
      return {
        status: "skipped",
        manualSummary,
        logMessage: "synthesis returned no high-value sources",
      };
    }

    return {
      status: "ready",
      summary: synthesis.summary.trim(),
      solutions,
      selected,
    };
  }

  function saveNodeErrorBrief(nodeId: string, queries: string[], err: unknown): ResearchResult {
    const message = err instanceof Error ? err.message : String(err);
    const current = store.getNode(nodeId);
    if (!current || current.status !== "active") {
      return { status: "error", brief: null, added_sources: [] };
    }
    const errorBrief: ResearchBrief = {
      status: "error",
      summary: "Research failed before a brief could be generated.",
      solutions: [],
      citations: [],
      queries,
      generated_at: new Date().toISOString(),
      auto_added_source_ids: [],
      error: message,
    };
    let saved: ResearchBrief | null = null;
    store.transaction(() => {
      const fresh = store.getNode(nodeId);
      if (!fresh || fresh.status !== "active") return;
      store.updateNode(nodeId, { research: errorBrief });
      store.writeSnapshot("llm_auto_add", `Research failed: ${fresh.title.slice(0, 45)}`);
      saved = errorBrief;
    });
    return { status: "error", brief: saved, added_sources: [] };
  }

  function saveClusterErrorBrief(clusterId: string, queries: string[], err: unknown): ResearchResult {
    const message = err instanceof Error ? err.message : String(err);
    const current = store.getCluster(clusterId);
    if (!current || current.status !== "active") {
      return { status: "error", brief: null, added_sources: [] };
    }
    const errorBrief: ResearchBrief = {
      status: "error",
      summary: "Research failed before a brief could be generated.",
      solutions: [],
      citations: [],
      queries,
      generated_at: new Date().toISOString(),
      auto_added_source_ids: [],
      error: message,
    };
    let saved: ResearchBrief | null = null;
    store.transaction(() => {
      const fresh = store.getCluster(clusterId);
      if (!fresh || fresh.status !== "active") return;
      store.updateCluster(clusterId, { research: errorBrief });
      store.writeSnapshot("llm_auto_add", `Research failed: ${fresh.title.slice(0, 45)}`);
      saved = errorBrief;
    });
    return { status: "error", brief: saved, added_sources: [] };
  }

  async function executeNodeResearch(
    nodeId: string,
    trigger: "auto" | "manual",
  ): Promise<ResearchResult> {
    const node = store.getNode(nodeId);
    if (!node) throw new ResearchNotFoundError(`Node not found: ${nodeId}`);
    if (node.status !== "active") throw new ResearchValidationError(`Node is not active: ${nodeId}`);
    if (node.kind !== "idea") {
      throw new ResearchValidationError(`Research is only supported for idea nodes: ${nodeId}`);
    }

    let queries: string[] = [];
    try {
      const graph = store.getGraph();
      const researchContext = buildNodeResearchContext(node, graph);
      const forceResearch = trigger === "manual";
      const planPrompt = buildPlanPrompt(researchContext, forceResearch);
      const rawPlan = await llm.chatJson(RESEARCH_PLAN_SYSTEM_PROMPT, planPrompt, {
        tier: "fast",
        maxTokens: 4096,
      });
      const parsedPlan: unknown = JSON.parse(rawPlan);
      const plan = ResearchPlanSchema.parse(parsedPlan);
      if (trigger === "auto" && !plan.should_research) {
        return { status: "skipped", brief: null, added_sources: [] };
      }
      queries = plan.queries.map((query) => query.trim()).filter((query) => query.length > 0);
      if (queries.length === 0) {
        if (trigger === "manual") {
          queries = [node.title];
        } else {
          console.error(`mind auto-research skipped for ${nodeId}: no search queries`);
          return { status: "skipped", brief: null, added_sources: [] };
        }
      }

      const linkedUrls = linkedSourceUrlsForNodeIds([node.id], graph);
      const outcome = await gatherGroundedResearch(
        researchContext,
        queries,
        linkedUrls,
        trigger,
      );

      if (outcome.status === "skipped") {
        if (trigger === "auto") {
          console.error(`mind auto-research skipped for ${nodeId}: ${outcome.logMessage}`);
          return { status: "skipped", brief: null, added_sources: [] };
        }
        const skippedBrief: ResearchBrief = {
          status: "skipped",
          summary: outcome.manualSummary,
          solutions: [],
          citations: [],
          queries,
          generated_at: new Date().toISOString(),
          auto_added_source_ids: [],
          error: null,
        };
        const current = store.getNode(nodeId);
        if (!current || current.status !== "active") {
          return { status: "skipped", brief: null, added_sources: [] };
        }
        let savedBrief: ResearchBrief | null = null;
        store.transaction(() => {
          const fresh = store.getNode(nodeId);
          if (!fresh || fresh.status !== "active") return;
          store.updateNode(nodeId, { research: skippedBrief });
          store.writeSnapshot("llm_auto_add", `Researched: ${fresh.title.slice(0, 45)} (+0 sources)`);
          savedBrief = skippedBrief;
        });
        if (savedBrief === null) return { status: "skipped", brief: null, added_sources: [] };
        return { status: "skipped", brief: savedBrief, added_sources: [] };
      }

      const current = store.getNode(nodeId);
      if (!current || current.status !== "active") {
        return { status: "skipped", brief: null, added_sources: [] };
      }

      let resultBrief: ResearchBrief | null = null;
      const addedSources: MindNode[] = [];
      store.transaction(() => {
        const fresh = store.getNode(nodeId);
        if (!fresh || fresh.status !== "active") return;
        store.writeSnapshot("llm_auto_add", `Before research: ${fresh.title.slice(0, 50)}`);

        const graph = store.getGraph();
        const activeNodes = graph.nodes;
        const activeEdges = graph.edges;
        const obstacles: PlacementObstacle[] = activeNodes.map((activeNode) => ({
          id: activeNode.id,
          x: activeNode.x,
          y: activeNode.y,
          height: estimateNodeHeight(activeNode),
        }));
        const resolvedNodeIds = new Map<string, string>();
        const autoAddedSourceIds: string[] = [];
        const createdSources: MindNode[] = [];

        for (const selection of outcome.selected) {
          const candidate = selection.candidate;
          const existing = store.findActiveSourceByUrl(candidate.url);
          let sourceNode: MindNode;

          if (existing !== null) {
            sourceNode = existing;
            const connected = activeEdges.some(
              (edge) =>
                (edge.from_node_id === existing.id && edge.to_node_id === fresh.id) ||
                (edge.from_node_id === fresh.id && edge.to_node_id === existing.id),
            );
            if (!connected) {
              store.createEdge({
                from_node_id: existing.id,
                to_node_id: fresh.id,
                relation: "supports",
                reason: selection.why_relevant,
                strength: 3,
              });
            }
          } else {
            const sourceMeta: SourceMeta = { ...candidate.preview, read: false };
            const sourceHeight = estimateNodeHeight({ kind: "source", source: sourceMeta });
            const position = findNonOverlappingSlotNear(fresh, sourceHeight, obstacles);
            const sourceTitle =
              candidate.title.trim().length > 0 ? candidate.title.trim() : candidate.domain || candidate.url;
            const sourceBody = buildSourceBody(candidate);
            sourceNode = store.createNode({
              title: sourceTitle,
              body: sourceBody,
              kind: "source",
              source: sourceMeta,
              cluster_id: fresh.cluster_id,
              themes: fresh.themes.slice(0, 3),
              x: position.x,
              y: position.y,
            });
            obstacles.push({
              id: sourceNode.id,
              x: sourceNode.x,
              y: sourceNode.y,
              height: sourceHeight,
            });
            store.createEdge({
              from_node_id: sourceNode.id,
              to_node_id: fresh.id,
              relation: "supports",
              reason: selection.why_relevant,
              strength: 3,
            });
            autoAddedSourceIds.push(sourceNode.id);
            createdSources.push(sourceNode);
          }

          resolvedNodeIds.set(candidate.url, sourceNode.id);
        }

        const citations: ResearchCitation[] = outcome.selected.map((selection) => ({
          url: selection.candidate.url,
          title: selection.candidate.title,
          domain: selection.candidate.domain,
          node_id: resolvedNodeIds.get(selection.candidate.url) ?? null,
          why_relevant: selection.why_relevant,
        }));
        const brief: ResearchBrief = {
          status: "ready",
          summary: outcome.summary,
          solutions: outcome.solutions,
          citations,
          queries,
          generated_at: new Date().toISOString(),
          auto_added_source_ids: autoAddedSourceIds,
          error: null,
        };
        store.updateNode(nodeId, { research: brief });
        store.writeSnapshot(
          "llm_auto_add",
          `Researched: ${fresh.title.slice(0, 45)} (+${autoAddedSourceIds.length} sources)`,
        );
        resultBrief = brief;
        addedSources.push(...createdSources);
      });

      if (resultBrief === null) return { status: "skipped", brief: null, added_sources: [] };
      return { status: "ready", brief: resultBrief, added_sources: addedSources };
    } catch (err) {
      if (trigger === "auto") {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`mind auto-research failed for ${nodeId}: ${message}`);
        return { status: "skipped", brief: null, added_sources: [] };
      }
      return saveNodeErrorBrief(nodeId, queries, err);
    }
  }

  async function executeClusterResearch(clusterId: string): Promise<ResearchResult> {
    const cluster = store.getCluster(clusterId);
    if (!cluster) throw new ResearchNotFoundError(`Cluster not found: ${clusterId}`);
    if (cluster.status !== "active") {
      throw new ResearchValidationError(`Cluster is not active: ${clusterId}`);
    }

    let queries: string[] = [];
    try {
      const graph = store.getGraph();
      const memberIdeas = store.getClusterMemberIdeas(cluster.id);
      const context = buildClusterResearchContext(cluster, memberIdeas, graph);
      const planPrompt = buildPlanPrompt(context, true);
      const rawPlan = await llm.chatJson(RESEARCH_PLAN_SYSTEM_PROMPT, planPrompt, {
        tier: "fast",
        maxTokens: 4096,
      });
      const parsedPlan: unknown = JSON.parse(rawPlan);
      const plan = ResearchPlanSchema.parse(parsedPlan);
      queries = plan.queries.map((query) => query.trim()).filter((query) => query.length > 0);
      if (queries.length === 0) queries = [cluster.title];

      const linkedUrls = linkedSourceUrlsForNodeIds(memberIdeas.map((idea) => idea.id), graph);
      const outcome = await gatherGroundedResearch(context, queries, linkedUrls, "manual");

      if (outcome.status === "skipped") {
        const skippedBrief: ResearchBrief = {
          status: "skipped",
          summary: outcome.manualSummary,
          solutions: [],
          citations: [],
          queries,
          generated_at: new Date().toISOString(),
          auto_added_source_ids: [],
          error: null,
        };
        const currentCluster = store.getCluster(clusterId);
        if (!currentCluster || currentCluster.status !== "active") {
          return { status: "skipped", brief: null, added_sources: [] };
        }
        let savedBrief: ResearchBrief | null = null;
        store.transaction(() => {
          const freshCluster = store.getCluster(clusterId);
          if (!freshCluster || freshCluster.status !== "active") return;
          store.updateCluster(clusterId, { research: skippedBrief });
          store.writeSnapshot(
            "llm_auto_add",
            `Researched: ${freshCluster.title.slice(0, 45)} (+0 sources)`,
          );
          savedBrief = skippedBrief;
        });
        if (savedBrief === null) return { status: "skipped", brief: null, added_sources: [] };
        return { status: "skipped", brief: savedBrief, added_sources: [] };
      }

      const currentCluster = store.getCluster(clusterId);
      if (!currentCluster || currentCluster.status !== "active") {
        return { status: "skipped", brief: null, added_sources: [] };
      }

      let resultBrief: ResearchBrief | null = null;
      const addedSources: MindNode[] = [];
      store.transaction(() => {
        const freshCluster = store.getCluster(clusterId);
        if (!freshCluster || freshCluster.status !== "active") return;
        store.writeSnapshot("llm_auto_add", `Before research: ${freshCluster.title.slice(0, 50)}`);

        const graph = store.getGraph();
        const activeNodes = graph.nodes;
        const activeEdges = graph.edges;
        const freshMemberIdeas = store.getClusterMemberIdeas(freshCluster.id);
        const leadIdea = freshMemberIdeas[0] ?? null;
        const anchor = leadIdea ?? { x: 0, y: 0 };
        const obstacles: PlacementObstacle[] = activeNodes.map((activeNode) => ({
          id: activeNode.id,
          x: activeNode.x,
          y: activeNode.y,
          height: estimateNodeHeight(activeNode),
        }));
        const resolvedNodeIds = new Map<string, string>();
        const autoAddedSourceIds: string[] = [];
        const createdSources: MindNode[] = [];

        for (const selection of outcome.selected) {
          const candidate = selection.candidate;
          const existing = store.findActiveSourceByUrl(candidate.url);
          let sourceNode: MindNode;

          if (existing !== null) {
            sourceNode = existing;
            if (leadIdea !== null) {
              const connected = activeEdges.some(
                (edge) =>
                  (edge.from_node_id === existing.id && edge.to_node_id === leadIdea.id) ||
                  (edge.from_node_id === leadIdea.id && edge.to_node_id === existing.id),
              );
              if (!connected) {
                store.createEdge({
                  from_node_id: existing.id,
                  to_node_id: leadIdea.id,
                  relation: "supports",
                  reason: selection.why_relevant,
                  strength: 3,
                });
              }
            }
          } else {
            const sourceMeta: SourceMeta = { ...candidate.preview, read: false };
            const sourceHeight = estimateNodeHeight({ kind: "source", source: sourceMeta });
            const position = findNonOverlappingSlotNear(anchor, sourceHeight, obstacles);
            const sourceTitle =
              candidate.title.trim().length > 0 ? candidate.title.trim() : candidate.domain || candidate.url;
            const sourceBody = buildSourceBody(candidate);
            sourceNode = store.createNode({
              title: sourceTitle,
              body: sourceBody,
              kind: "source",
              source: sourceMeta,
              cluster_id: freshCluster.id,
              themes: leadIdea !== null ? leadIdea.themes.slice(0, 3) : [],
              x: position.x,
              y: position.y,
            });
            obstacles.push({
              id: sourceNode.id,
              x: sourceNode.x,
              y: sourceNode.y,
              height: sourceHeight,
            });
            if (leadIdea !== null) {
              store.createEdge({
                from_node_id: sourceNode.id,
                to_node_id: leadIdea.id,
                relation: "supports",
                reason: selection.why_relevant,
                strength: 3,
              });
            }
            autoAddedSourceIds.push(sourceNode.id);
            createdSources.push(sourceNode);
          }

          resolvedNodeIds.set(candidate.url, sourceNode.id);
        }

        const citations: ResearchCitation[] = outcome.selected.map((selection) => ({
          url: selection.candidate.url,
          title: selection.candidate.title,
          domain: selection.candidate.domain,
          node_id: resolvedNodeIds.get(selection.candidate.url) ?? null,
          why_relevant: selection.why_relevant,
        }));
        const brief: ResearchBrief = {
          status: "ready",
          summary: outcome.summary,
          solutions: outcome.solutions,
          citations,
          queries,
          generated_at: new Date().toISOString(),
          auto_added_source_ids: autoAddedSourceIds,
          error: null,
        };
        store.updateCluster(clusterId, { research: brief });
        store.writeSnapshot(
          "llm_auto_add",
          `Researched: ${freshCluster.title.slice(0, 45)} (+${autoAddedSourceIds.length} sources)`,
        );
        resultBrief = brief;
        addedSources.push(...createdSources);
      });

      if (resultBrief === null) return { status: "skipped", brief: null, added_sources: [] };
      return { status: "ready", brief: resultBrief, added_sources: addedSources };
    } catch (err) {
      return saveClusterErrorBrief(clusterId, queries, err);
    }
  }

  function startNodeResearch(nodeId: string, trigger: "auto" | "manual"): Promise<ResearchResult> {
    const existingPromise = inFlightPromises.get(nodeId);
    if (existingPromise !== undefined) return existingPromise;
    inFlight.add(nodeId);
    const promise = executeNodeResearch(nodeId, trigger).finally(() => {
      inFlight.delete(nodeId);
      inFlightPromises.delete(nodeId);
    });
    inFlightPromises.set(nodeId, promise);
    return promise;
  }

  function startClusterResearch(clusterId: string): Promise<ResearchResult> {
    const existingPromise = inFlightPromises.get(clusterId);
    if (existingPromise !== undefined) return existingPromise;
    inFlight.add(clusterId);
    const promise = executeClusterResearch(clusterId).finally(() => {
      inFlight.delete(clusterId);
      inFlightPromises.delete(clusterId);
    });
    inFlightPromises.set(clusterId, promise);
    return promise;
  }

  async function researchNode(
    nodeId: string,
    opts?: { trigger?: "auto" | "manual" },
  ): Promise<ResearchResult> {
    const trigger = opts?.trigger ?? "manual";
    const node = store.getNode(nodeId);
    if (!node) throw new ResearchNotFoundError(`Node not found: ${nodeId}`);
    if (node.status !== "active") throw new ResearchValidationError(`Node is not active: ${nodeId}`);
    if (node.kind !== "idea") {
      throw new ResearchValidationError(`Research is only supported for idea nodes: ${nodeId}`);
    }
    if (!isConfigured()) throw new ResearchNotConfiguredError();
    return startNodeResearch(nodeId, trigger);
  }

  async function researchCluster(clusterId: string): Promise<ResearchResult> {
    const cluster = store.getCluster(clusterId);
    if (!cluster) throw new ResearchNotFoundError(`Cluster not found: ${clusterId}`);
    if (cluster.status !== "active") {
      throw new ResearchValidationError(`Cluster is not active: ${clusterId}`);
    }
    if (!isConfigured()) throw new ResearchNotConfiguredError();
    return startClusterResearch(clusterId);
  }

  function startNodeResearchAsync(nodeId: string): boolean {
    const node = store.getNode(nodeId);
    if (!node) throw new ResearchNotFoundError(`Node not found: ${nodeId}`);
    if (node.status !== "active") throw new ResearchValidationError(`Node is not active: ${nodeId}`);
    if (node.kind !== "idea") {
      throw new ResearchValidationError(`Research is only supported for idea nodes: ${nodeId}`);
    }
    if (!isConfigured()) throw new ResearchNotConfiguredError();
    const promise = startNodeResearch(nodeId, "manual");
    void promise.catch((err) => {
      console.error(
        `mind manual research failed for ${nodeId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    return true;
  }

  function startClusterResearchAsync(clusterId: string): boolean {
    const cluster = store.getCluster(clusterId);
    if (!cluster) throw new ResearchNotFoundError(`Cluster not found: ${clusterId}`);
    if (cluster.status !== "active") {
      throw new ResearchValidationError(`Cluster is not active: ${clusterId}`);
    }
    if (!isConfigured()) throw new ResearchNotConfiguredError();
    const promise = startClusterResearch(clusterId);
    void promise.catch((err) => {
      console.error(
        `mind manual research failed for ${clusterId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    return true;
  }

  function scheduleAutoResearch(result: IngestResult): string[] {
    if (!isConfigured() || result.fallback) return [];
    const scheduled: string[] = [];
    for (const node of result.nodes) {
      if (node.kind !== "idea") continue;
      if (scheduled.length >= 2) break;
      if (inFlight.has(node.id)) continue;
      const promise = startNodeResearch(node.id, "auto");
      void promise.catch((err) => {
        console.error(
          `mind auto-research failed for ${node.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      scheduled.push(node.id);
    }
    return scheduled;
  }

  return {
    isConfigured,
    getActiveTargetIds,
    scheduleAutoResearch,
    researchNode,
    researchCluster,
    startNodeResearchAsync,
    startClusterResearchAsync,
  };
}

// Supports both `new ResearchService(...)` and `ResearchService(...)` call styles.
export const ResearchService = createResearchService as unknown as {
  new (
    store: MindStore,
    llm: LlmClient,
    searchClient: SearchClient,
    deps?: ResearchServiceDeps,
  ): ResearchServiceHandle;
  (
    store: MindStore,
    llm: LlmClient,
    searchClient: SearchClient,
    deps?: ResearchServiceDeps,
  ): ResearchServiceHandle;
};
