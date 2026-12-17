import type { MindStore } from "../db/store";
import type { Edge, Insight, MindNode, Suggestion } from "../db/types";
import type { LlmClient } from "../llm/client";
import { SUGGESTIONS_GENERATE_SYSTEM_PROMPT } from "../llm/prompts";
import { SuggestionGenerateSchema, type SuggestionGenerate } from "../llm/schema";
import { computePlacement } from "./capture";
import { buildStructuralHints } from "./insights";

export class SuggestionNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SuggestionNotFoundError";
  }
}

export class SuggestionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SuggestionValidationError";
  }
}

export interface SuggestionServiceHandle {
  generateSuggestions(opts?: {
    insightId?: string;
  }): Promise<{ summary: string; created: Suggestion[]; skipped_duplicates: number }>;
  promoteSuggestion(
    id: string,
    opts?: { title?: string; body?: string },
  ): { suggestion: Suggestion; node: MindNode; edges: Edge[]; reused: boolean };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function normalizedTitle(title: string): string {
  return title.trim().toLowerCase();
}

export function SuggestionService(store: MindStore, llm: LlmClient): SuggestionServiceHandle {
  async function generateSuggestions(opts?: {
    insightId?: string;
  }): Promise<{ summary: string; created: Suggestion[]; skipped_duplicates: number }> {
    const board = store.getCompactBoardSummary();
    if (board.nodes.length < 1) {
      throw new SuggestionValidationError("Add at least one card before generating suggestions");
    }

    let focusInsight: Insight | null = null;
    if (opts?.insightId !== undefined) {
      const insight = store.getInsight(opts.insightId);
      if (insight === null) {
        throw new SuggestionNotFoundError(`Insight not found: ${opts.insightId}`);
      }
      focusInsight = insight;
    }

    const insights = store.listInsightsFiltered();
    const existingSuggestions = store.listSuggestionsFiltered();
    const userFeedback = store.listSuggestionFeedback(30);
    const structuralHints = buildStructuralHints(board);
    const userPrompt = JSON.stringify({
      board,
      insights,
      focus_insight: focusInsight,
      existing_suggestions: existingSuggestions,
      user_feedback: userFeedback,
      structural_hints: structuralHints,
    });

    const raw = await llm.chatJson(SUGGESTIONS_GENERATE_SYSTEM_PROMPT, userPrompt, {
      tier: "thinking",
      maxTokens: 65536,
    });

    let discovered: SuggestionGenerate;
    try {
      const parsed: unknown = JSON.parse(raw);
      discovered = SuggestionGenerateSchema.parse(parsed);
    } catch (err) {
      throw new Error(`Suggestions generation response was invalid: ${errorMessage(err)}`);
    }

    const activeNodeIds = new Set(board.nodes.map((node) => node.id));
    const existingInsightIds = new Set(
      store.listInsightsFiltered({ includeDismissed: true }).map((insight) => insight.id),
    );
    if (focusInsight !== null) existingInsightIds.add(focusInsight.id);
    const defaultInsightId = opts?.insightId ?? null;

    const seenTitles = new Set(existingSuggestions.map((suggestion) => normalizedTitle(suggestion.title)));
    let skippedDuplicates = 0;
    const candidates: Array<{
      kind: Suggestion["kind"];
      title: string;
      body: string;
      rationale: string;
      node_ids: string[];
      insight_id: string | null;
    }> = [];

    for (const candidate of discovered.suggestions) {
      const titleKey = normalizedTitle(candidate.title);
      if (seenTitles.has(titleKey)) {
        skippedDuplicates += 1;
        continue;
      }
      seenTitles.add(titleKey);

      const filteredNodeIds: string[] = [];
      const seenNodeIds = new Set<string>();
      for (const nodeId of candidate.node_ids) {
        if (!activeNodeIds.has(nodeId) || seenNodeIds.has(nodeId)) continue;
        seenNodeIds.add(nodeId);
        filteredNodeIds.push(nodeId);
      }

      const candidateInsightId =
        candidate.insight_id !== undefined &&
        candidate.insight_id !== null &&
        existingInsightIds.has(candidate.insight_id)
          ? candidate.insight_id
          : defaultInsightId;

      candidates.push({
        kind: candidate.kind,
        title: candidate.title,
        body: candidate.body,
        rationale: candidate.rationale,
        node_ids: filteredNodeIds,
        insight_id: candidateInsightId,
      });
    }

    const summary = discovered.summary.trim();
    const created: Suggestion[] = [];
    store.transaction(() => {
      for (const candidate of candidates) {
        created.push(
          store.createSuggestion({
            kind: candidate.kind,
            title: candidate.title,
            body: candidate.body,
            rationale: candidate.rationale,
            node_ids: candidate.node_ids,
            insight_id: candidate.insight_id,
            status: "pending",
          }),
        );
      }
      if (created.length > 0) {
        store.writeSnapshot("llm_auto_add", `Found suggestions: ${summary.slice(0, 60)}`);
      }
    });

    return {
      summary,
      created,
      skipped_duplicates: skippedDuplicates,
    };
  }

  function promoteSuggestion(
    id: string,
    opts?: { title?: string; body?: string },
  ): { suggestion: Suggestion; node: MindNode; edges: Edge[]; reused: boolean } {
    const suggestion = store.getSuggestion(id);
    if (suggestion === null) throw new SuggestionNotFoundError(`Suggestion not found: ${id}`);

    if (suggestion.promoted_node_id !== null) {
      const existingNode = store.getNode(suggestion.promoted_node_id);
      if (existingNode !== null && existingNode.status === "active") {
        return { suggestion, node: existingNode, edges: [], reused: true };
      }
    }

    if (suggestion.status !== "accepted") {
      throw new SuggestionValidationError(
        "Accept the suggestion with a reason before turning it into a card",
      );
    }

    const decisionReason =
      suggestion.decision_reason !== null ? suggestion.decision_reason.trim() : "";
    const composedBody =
      decisionReason.length > 0
        ? `${suggestion.body}\n\nMy take: ${decisionReason}`
        : suggestion.body;
    const body = (opts?.body ?? composedBody).trim();
    if (body.length === 0) {
      throw new SuggestionValidationError("Suggestion has no body to turn into a card");
    }
    const title = opts?.title?.trim() || suggestion.title.trim() || body.slice(0, 56);

    let result!: { suggestion: Suggestion; node: MindNode; edges: Edge[]; reused: boolean };
    store.transaction(() => {
      const graphNodes = store.getGraph().nodes;
      const activeNodesById = new Map(graphNodes.map((node) => [node.id, node]));
      const activeLinkedNodes: MindNode[] = [];
      const seenLinkedNodeIds = new Set<string>();
      for (const nodeId of suggestion.node_ids) {
        if (seenLinkedNodeIds.has(nodeId)) continue;
        const linkedNode = activeNodesById.get(nodeId);
        if (linkedNode !== undefined) {
          seenLinkedNodeIds.add(nodeId);
          activeLinkedNodes.push(linkedNode);
        }
      }

      const placement = computePlacement(
        activeLinkedNodes[0] !== undefined ? { near_node_id: activeLinkedNodes[0].id } : {},
        graphNodes,
      );

      const node = store.createNode({
        title,
        body,
        x: placement.x,
        y: placement.y,
        meta: { from_suggestion_id: suggestion.id, suggestion_kind: suggestion.kind },
      });

      const edges: Edge[] = [];
      const reason = `Promoted suggestion: ${title}`;
      for (const linkedNode of activeLinkedNodes) {
        edges.push(
          store.createEdge({
            from_node_id: node.id,
            to_node_id: linkedNode.id,
            relation: "supports",
            reason,
            strength: 2,
          }),
        );
      }

      const updatedSuggestion = store.updateSuggestion(suggestion.id, { promoted_node_id: node.id });
      if (updatedSuggestion === null) throw new SuggestionNotFoundError(`Suggestion not found: ${id}`);
      store.writeSnapshot("user", `Promoted suggestion: ${title.slice(0, 60)}`);
      result = { suggestion: updatedSuggestion, node, edges, reused: false };
    });

    return result;
  }

  return { generateSuggestions, promoteSuggestion };
}
