import { normalizeThemes, type CompactBoardSummary, type MindStore } from "../db/store";
import type { Edge, EdgeRelation, EdgeStrength, Insight, MindNode } from "../db/types";
import type { LlmClient } from "../llm/client";
import { INSIGHTS_DISCOVER_SYSTEM_PROMPT, INSIGHTS_DRAFT_SYSTEM_PROMPT } from "../llm/prompts";
import {
  InsightDiscoverSchema,
  InsightDraftSchema,
  type InsightDiscover,
  type InsightDraft,
} from "../llm/schema";
import { computePlacement } from "./capture";

export class InsightNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InsightNotFoundError";
  }
}

export class InsightValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InsightValidationError";
  }
}

export interface CrossClusterBridgeHint {
  from_node_id: string;
  to_node_id: string;
  from_cluster: string;
  to_cluster: string;
  relation: EdgeRelation;
  reason: string;
  strength: EdgeStrength;
}

export interface HubNodeHint {
  id: string;
  title: string;
  degree: number;
  cluster_id: string | null;
}

export interface UnlinkedClusterPairHint {
  cluster_a_title: string;
  cluster_b_title: string;
  shared_themes: string[];
}

export interface StructuralHints {
  cross_cluster_bridges: CrossClusterBridgeHint[];
  hub_nodes: HubNodeHint[];
  unlinked_cluster_pairs: UnlinkedClusterPairHint[];
}

function clusterPairKey(clusterA: string, clusterB: string): string {
  return [clusterA, clusterB].sort().join("\u0000");
}

export function buildStructuralHints(board: CompactBoardSummary): StructuralHints {
  const nodeById = new Map(board.nodes.map((node) => [node.id, node]));
  const clusterById = new Map(board.clusters.map((cluster) => [cluster.id, cluster]));
  const degrees = new Map<string, number>(board.nodes.map((node) => [node.id, 0]));
  const linkedClusterPairs = new Set<string>();
  const crossClusterBridges: CrossClusterBridgeHint[] = [];

  for (const edge of board.edges) {
    const fromNode = nodeById.get(edge.from_node_id);
    const toNode = nodeById.get(edge.to_node_id);
    if (fromNode === undefined || toNode === undefined) continue;
    degrees.set(fromNode.id, (degrees.get(fromNode.id) ?? 0) + 1);
    degrees.set(toNode.id, (degrees.get(toNode.id) ?? 0) + 1);

    if (fromNode.cluster_id === null || toNode.cluster_id === null) continue;
    if (fromNode.cluster_id === toNode.cluster_id) continue;
    linkedClusterPairs.add(clusterPairKey(fromNode.cluster_id, toNode.cluster_id));
    if (crossClusterBridges.length >= 25) continue;
    crossClusterBridges.push({
      from_node_id: edge.from_node_id,
      to_node_id: edge.to_node_id,
      from_cluster: clusterById.get(fromNode.cluster_id)?.title ?? fromNode.cluster_id,
      to_cluster: clusterById.get(toNode.cluster_id)?.title ?? toNode.cluster_id,
      relation: edge.relation,
      reason: edge.reason,
      strength: edge.strength,
    });
  }

  const hubNodes: HubNodeHint[] = board.nodes
    .map((node) => ({
      id: node.id,
      title: node.title,
      degree: degrees.get(node.id) ?? 0,
      cluster_id: node.cluster_id,
    }))
    .sort((a, b) => b.degree - a.degree || a.title.localeCompare(b.title) || a.id.localeCompare(b.id))
    .slice(0, 8);

  const clusterThemes = new Map<string, Map<string, string>>();
  for (const cluster of board.clusters) {
    const themes = new Map<string, string>();
    for (const node of board.nodes) {
      if (node.cluster_id !== cluster.id) continue;
      for (const theme of normalizeThemes(node.themes)) {
        const key = theme.toLowerCase();
        if (!themes.has(key)) themes.set(key, theme);
      }
    }
    clusterThemes.set(cluster.id, themes);
  }

  const orderedClusters = [...board.clusters].sort(
    (a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id),
  );
  const pairCandidates: Array<{ hint: UnlinkedClusterPairHint; index: number }> = [];
  for (let first = 0; first < orderedClusters.length; first += 1) {
    const clusterA = orderedClusters[first]!;
    for (let second = first + 1; second < orderedClusters.length; second += 1) {
      const clusterB = orderedClusters[second]!;
      if (linkedClusterPairs.has(clusterPairKey(clusterA.id, clusterB.id))) continue;
      const themesA = clusterThemes.get(clusterA.id) ?? new Map<string, string>();
      const themesB = clusterThemes.get(clusterB.id) ?? new Map<string, string>();
      const sharedThemes = [...themesA.keys()]
        .filter((key) => themesB.has(key))
        .map((key) => themesA.get(key)!)
        .sort((a, b) => a.localeCompare(b));
      pairCandidates.push({
        hint: {
          cluster_a_title: clusterA.title,
          cluster_b_title: clusterB.title,
          shared_themes: sharedThemes,
        },
        index: pairCandidates.length,
      });
    }
  }
  const unlinkedClusterPairs = pairCandidates
    .sort((a, b) => b.hint.shared_themes.length - a.hint.shared_themes.length || a.index - b.index)
    .slice(0, 15)
    .map((candidate) => candidate.hint);

  return {
    cross_cluster_bridges: crossClusterBridges,
    hub_nodes: hubNodes,
    unlinked_cluster_pairs: unlinkedClusterPairs,
  };
}

export interface InsightServiceHandle {
  discoverInsights(): Promise<{ summary: string; created: Insight[]; skipped_duplicates: number }>;
  draftInsight(nodeIds: string[]): Promise<InsightDraft>;
  promoteHypothesis(
    insightId: string,
    opts?: { title?: string; body?: string },
  ): { insight: Insight; node: MindNode; edges: Edge[]; reused: boolean };
}

function chainDedupeKey(nodeIds: readonly string[]): string {
  return [...nodeIds].sort().join("|");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function InsightService(store: MindStore, llm: LlmClient): InsightServiceHandle {
  async function discoverInsights(): Promise<{
    summary: string;
    created: Insight[];
    skipped_duplicates: number;
  }> {
    const board = store.getCompactBoardSummary();
    if (board.nodes.length < 2) {
      throw new InsightValidationError("Add at least two cards before finding insights");
    }

    const existingInsights = store.listInsightsFiltered({ includeDismissed: true });
    const structuralHints = buildStructuralHints(board);
    const userFeedback = store.listSuggestionFeedback(30);
    const userPrompt = JSON.stringify({
      board,
      existing_insights: existingInsights,
      structural_hints: structuralHints,
      user_feedback: userFeedback,
    });

    const raw = await llm.chatJson(INSIGHTS_DISCOVER_SYSTEM_PROMPT, userPrompt, {
      tier: "thinking",
      maxTokens: 65536,
    });

    let discovered: InsightDiscover;
    try {
      const parsed: unknown = JSON.parse(raw);
      discovered = InsightDiscoverSchema.parse(parsed);
    } catch (err) {
      throw new Error(`Insights discovery response was invalid: ${errorMessage(err)}`);
    }

    const activeNodeIds = new Set(board.nodes.map((node) => node.id));
    const seenChainKeys = new Set(existingInsights.map((insight) => chainDedupeKey(insight.node_ids)));
    let skippedDuplicates = 0;
    const candidates: Array<{ title: string; narrative: string; hypothesis: string; node_ids: string[] }> = [];

    for (const candidate of discovered.insights) {
      const filteredNodeIds: string[] = [];
      const seenNodeIds = new Set<string>();
      for (const nodeId of candidate.node_ids) {
        if (!activeNodeIds.has(nodeId) || seenNodeIds.has(nodeId)) continue;
        seenNodeIds.add(nodeId);
        filteredNodeIds.push(nodeId);
      }
      if (filteredNodeIds.length < 2) continue;
      const key = chainDedupeKey(filteredNodeIds);
      if (seenChainKeys.has(key)) {
        skippedDuplicates += 1;
        continue;
      }
      seenChainKeys.add(key);
      candidates.push({
        title: candidate.title,
        narrative: candidate.narrative,
        hypothesis: candidate.hypothesis,
        node_ids: filteredNodeIds,
      });
    }

    const created: Insight[] = [];
    store.transaction(() => {
      for (const candidate of candidates) {
        created.push(
          store.createInsight({
            title: candidate.title,
            narrative: candidate.narrative,
            hypothesis: candidate.hypothesis,
            node_ids: candidate.node_ids,
            status: "suggested",
            origin: "ai",
          }),
        );
      }
      if (created.length > 0) {
        store.writeSnapshot("llm_auto_add", `Found insights: ${discovered.summary.slice(0, 60)}`);
      }
    });

    return {
      summary: discovered.summary.trim(),
      created,
      skipped_duplicates: skippedDuplicates,
    };
  }

  async function draftInsight(nodeIds: string[]): Promise<InsightDraft> {
    const board = store.getCompactBoardSummary();
    const activeNodesById = new Map(board.nodes.map((node) => [node.id, node]));
    const normalizedNodeIds: string[] = [];
    const seenNodeIds = new Set<string>();
    for (const nodeId of nodeIds) {
      if (seenNodeIds.has(nodeId) || !activeNodesById.has(nodeId)) continue;
      seenNodeIds.add(nodeId);
      normalizedNodeIds.push(nodeId);
    }
    if (normalizedNodeIds.length < 2) {
      throw new InsightValidationError("Select at least two cards to draft an insight");
    }

    const selectedSet = new Set(normalizedNodeIds);
    const selectedNodes = normalizedNodeIds.map((nodeId) => activeNodesById.get(nodeId)!);
    const connectingEdges = board.edges.filter(
      (edge) => selectedSet.has(edge.from_node_id) && selectedSet.has(edge.to_node_id),
    );
    const referencedClusterIds = new Set(
      selectedNodes
        .map((node) => node.cluster_id)
        .filter((clusterId): clusterId is string => clusterId !== null),
    );
    const clusterContext = board.clusters.filter((cluster) => referencedClusterIds.has(cluster.id));
    const userPrompt = JSON.stringify({
      selected_nodes: selectedNodes,
      connecting_edges: connectingEdges,
      cluster_context: clusterContext,
      user_feedback: store.listSuggestionFeedback(30),
    });

    const raw = await llm.chatJson(INSIGHTS_DRAFT_SYSTEM_PROMPT, userPrompt, {
      tier: "thinking",
      maxTokens: 65536,
    });

    let parsed: InsightDraft;
    try {
      const rawParsed: unknown = JSON.parse(raw);
      parsed = InsightDraftSchema.parse(rawParsed);
    } catch (err) {
      throw new Error(`Insights draft response was invalid: ${errorMessage(err)}`);
    }

    return {
      title: parsed.title,
      narrative: parsed.narrative,
      hypothesis: parsed.hypothesis,
      node_ids: normalizedNodeIds,
    };
  }

  function promoteHypothesis(
    insightId: string,
    opts?: { title?: string; body?: string },
  ): { insight: Insight; node: MindNode; edges: Edge[]; reused: boolean } {
    const insight = store.getInsight(insightId);
    if (insight === null) throw new InsightNotFoundError(`Insight not found: ${insightId}`);

    if (insight.promoted_node_id !== null) {
      const existingNode = store.getNode(insight.promoted_node_id);
      if (existingNode !== null && existingNode.status === "active") {
        return { insight, node: existingNode, edges: [], reused: true };
      }
    }

    const body = (opts?.body ?? insight.hypothesis).trim();
    if (body.length === 0) {
      throw new InsightValidationError("Insight has no hypothesis to turn into a card");
    }
    const title = opts?.title?.trim() || insight.title.trim() || body.slice(0, 56);

    let result!: { insight: Insight; node: MindNode; edges: Edge[]; reused: boolean };
    store.transaction(() => {
      const graphNodes = store.getGraph().nodes;
      const activeNodesById = new Map(graphNodes.map((node) => [node.id, node]));
      const activeChainNodes: MindNode[] = [];
      for (const nodeId of insight.node_ids) {
        const chainNode = activeNodesById.get(nodeId);
        if (chainNode !== undefined) activeChainNodes.push(chainNode);
      }

      const placement = computePlacement(
        activeChainNodes[0] !== undefined ? { near_node_id: activeChainNodes[0].id } : {},
        graphNodes,
      );

      const normalizedThemes = normalizeThemes(activeChainNodes.flatMap((node) => node.themes));
      const themeCounts = new Map<string, number>();
      const themeFirstIndex = new Map<string, number>();
      normalizedThemes.forEach((theme, index) => {
        themeFirstIndex.set(theme.toLowerCase(), index);
      });
      for (const chainNode of activeChainNodes) {
        const seenInNode = new Set<string>();
        for (const rawTheme of chainNode.themes) {
          const key = rawTheme.trim().toLowerCase();
          if (key.length === 0 || seenInNode.has(key)) continue;
          seenInNode.add(key);
          themeCounts.set(key, (themeCounts.get(key) ?? 0) + 1);
        }
      }
      const themes = normalizedThemes
        .slice()
        .sort((first, second) => {
          const countDiff =
            (themeCounts.get(second.toLowerCase()) ?? 0) - (themeCounts.get(first.toLowerCase()) ?? 0);
          if (countDiff !== 0) return countDiff;
          return (
            (themeFirstIndex.get(first.toLowerCase()) ?? 0) -
            (themeFirstIndex.get(second.toLowerCase()) ?? 0)
          );
        })
        .slice(0, 3);

      const node = store.createNode({
        title,
        body,
        themes,
        x: placement.x,
        y: placement.y,
        meta: { from_insight_id: insight.id, kind: "insight_hypothesis" },
      });

      const edges: Edge[] = [];
      const reason = `Hypothesis bridging insight: ${title}`;
      for (const chainNode of activeChainNodes) {
        edges.push(
          store.createEdge({
            from_node_id: node.id,
            to_node_id: chainNode.id,
            relation: "same_pattern",
            reason,
            strength: 2,
          }),
        );
      }

      const updatedInsight = store.updateInsight(insight.id, {
        promoted_node_id: node.id,
        ...(insight.status === "suggested" ? { status: "saved" } : {}),
      });
      if (updatedInsight === null) throw new InsightNotFoundError(`Insight not found: ${insightId}`);
      store.writeSnapshot("user", `Promoted insight hypothesis: ${title.slice(0, 60)}`);
      result = { insight: updatedInsight, node, edges, reused: false };
    });

    return result;
  }

  return { discoverInsights, draftInsight, promoteHypothesis };
}
