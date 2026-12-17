import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  HelpCircle,
  Lightbulb,
  Loader2,
  MessageSquarePlus,
  MousePointerClick,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { GraphState, Insight, InsightPatch, NewInsightInput, Suggestion } from "../api";

interface InsightsDrawerProps {
  graph: GraphState;
  activeTab: "insights" | "suggestions";
  onTabChange: (tab: "insights" | "suggestions") => void;
  activeInsightId: string | null;
  discovering: boolean;
  generatingSuggestions: boolean;
  busy: boolean;
  pickingMode: boolean;
  pickedNodeIds: string[];
  onClose: () => void;
  onDiscover: () => Promise<void>;
  onDraft: (
    nodeIds: string[],
  ) => Promise<{ title: string; narrative: string; hypothesis: string; node_ids: string[] } | null>;
  onCreate: (input: NewInsightInput) => Promise<Insight | null>;
  onUpdate: (id: string, patch: InsightPatch) => Promise<boolean>;
  onDismiss: (id: string) => Promise<void>;
  onPromote: (id: string) => Promise<void>;
  onGenerateSuggestions: (insightId?: string) => Promise<void>;
  onRespondSuggestion: (
    id: string,
    status: "accepted" | "rejected",
    reason: string,
  ) => Promise<boolean>;
  onUpdateSuggestionReason: (id: string, reason: string) => Promise<boolean>;
  onPromoteSuggestion: (id: string) => Promise<void>;
  onDeleteSuggestion: (id: string) => Promise<void>;
  onSpotlight: (id: string | null) => void;
  onSelectNode: (nodeId: string) => void;
  onPickingModeChange: (active: boolean) => void;
  onPickedNodeIdsChange: (nodeIds: string[]) => void;
}

export function InsightsDrawer({
  graph,
  activeTab,
  onTabChange,
  activeInsightId,
  discovering,
  generatingSuggestions,
  busy,
  pickingMode,
  pickedNodeIds,
  onClose,
  onDiscover,
  onDraft,
  onCreate,
  onUpdate,
  onDismiss,
  onPromote,
  onGenerateSuggestions,
  onRespondSuggestion,
  onUpdateSuggestionReason,
  onPromoteSuggestion,
  onDeleteSuggestion,
  onSpotlight,
  onSelectNode,
  onPickingModeChange,
  onPickedNodeIdsChange,
}: InsightsDrawerProps) {
  const [composerOpen, setComposerOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [narrative, setNarrative] = useState("");
  const [hypothesis, setHypothesis] = useState("");
  const [pickerQuery, setPickerQuery] = useState("");
  const [drafting, setDrafting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [mutating, setMutating] = useState(false);

  const onPickingModeChangeRef = useRef(onPickingModeChange);
  onPickingModeChangeRef.current = onPickingModeChange;
  useEffect(
    () => () => {
      onPickingModeChangeRef.current(false);
    },
    [],
  );

  useEffect(() => {
    if (activeTab !== "insights") {
      onPickingModeChangeRef.current(false);
    }
  }, [activeTab]);

  const nodesById = useMemo(
    () => new Map(graph.nodes.map((node) => [node.id, node] as const)),
    [graph.nodes],
  );
  const activeNodes = useMemo(
    () => graph.nodes.filter((node) => node.status === "active"),
    [graph.nodes],
  );
  const suggested = useMemo(
    () => graph.insights.filter((insight) => insight.status === "suggested"),
    [graph.insights],
  );
  const saved = useMemo(
    () => graph.insights.filter((insight) => insight.status === "saved"),
    [graph.insights],
  );
  const suggestions = useMemo(() => graph.suggestions ?? [], [graph.suggestions]);
  const pendingSuggestions = useMemo(
    () => suggestions.filter((suggestion) => suggestion.status === "pending"),
    [suggestions],
  );
  const decidedSuggestions = useMemo(
    () => suggestions.filter((suggestion) => suggestion.status !== "pending"),
    [suggestions],
  );
  const insightsById = useMemo(
    () => new Map(graph.insights.map((insight) => [insight.id, insight] as const)),
    [graph.insights],
  );

  const [respondingId, setRespondingId] = useState<string | null>(null);
  const [respondingStatus, setRespondingStatus] = useState<"accepted" | "rejected">("accepted");
  const [reasonDraft, setReasonDraft] = useState("");
  const [submittingSuggestion, setSubmittingSuggestion] = useState(false);
  const [editingReasonId, setEditingReasonId] = useState<string | null>(null);
  const [reasonEditDraft, setReasonEditDraft] = useState("");
  const [updatingReason, setUpdatingReason] = useState(false);
  const [decidedOpen, setDecidedOpen] = useState(() => pendingSuggestions.length === 0);

  const previousPendingCountRef = useRef(pendingSuggestions.length);
  useEffect(() => {
    const previous = previousPendingCountRef.current;
    previousPendingCountRef.current = pendingSuggestions.length;
    if (pendingSuggestions.length === 0 && previous > 0) setDecidedOpen(true);
  }, [pendingSuggestions.length]);

  useEffect(() => {
    if (
      respondingId !== null &&
      !suggestions.some((suggestion) => suggestion.id === respondingId && suggestion.status === "pending")
    ) {
      setRespondingId(null);
      setReasonDraft("");
    }
    if (
      editingReasonId !== null &&
      !suggestions.some(
        (suggestion) => suggestion.id === editingReasonId && suggestion.status !== "pending",
      )
    ) {
      setEditingReasonId(null);
      setReasonEditDraft("");
    }
  }, [suggestions, respondingId, editingReasonId]);

  const normalizedQuery = pickerQuery.trim().toLowerCase();
  const pickerMatches = useMemo(() => {
    const available = activeNodes.filter((node) => !pickedNodeIds.includes(node.id));
    const filtered =
      normalizedQuery.length === 0
        ? available
        : available.filter((node) => node.title.toLowerCase().includes(normalizedQuery));
    return filtered.slice(0, 6);
  }, [activeNodes, pickedNodeIds, normalizedQuery]);

  function titleOf(nodeId: string): string {
    const node = nodesById.get(nodeId);
    if (node === undefined) return "archived card";
    return node.title.trim().length > 0 ? node.title : "Untitled card";
  }

  function suggestionKindLabel(kind: Suggestion["kind"]): string {
    switch (kind) {
      case "question":
        return "Question";
      case "experiment":
        return "Experiment";
      case "connection":
        return "Connection";
      case "idea":
      default:
        return "Idea";
    }
  }

  function insightLabel(insight: Insight): string {
    const title = insight.title.trim();
    if (title.length > 0) return title;
    const narrative = insight.narrative.trim();
    return narrative.length > 0 ? narrative : "Untitled insight";
  }

  function resetComposerState(): void {
    setComposerOpen(false);
    setEditingId(null);
    setTitle("");
    setNarrative("");
    setHypothesis("");
    setPickerQuery("");
    onPickingModeChange(false);
    onPickedNodeIdsChange([]);
  }

  function openNewComposer(): void {
    if (composerOpen) {
      resetComposerState();
      return;
    }
    setEditingId(null);
    setTitle("");
    setNarrative("");
    setHypothesis("");
    setPickerQuery("");
    onPickingModeChange(false);
    onPickedNodeIdsChange([]);
    setComposerOpen(true);
  }

  function startEdit(insight: Insight): void {
    setEditingId(insight.id);
    setComposerOpen(true);
    setTitle(insight.title);
    setNarrative(insight.narrative);
    setHypothesis(insight.hypothesis);
    setPickerQuery("");
    onPickingModeChange(false);
    onPickedNodeIdsChange([...insight.node_ids]);
  }

  function togglePickingMode(): void {
    onPickingModeChange(!pickingMode);
  }

  function movePickedNode(index: number, offset: number): void {
    const targetIndex = index + offset;
    if (targetIndex < 0 || targetIndex >= pickedNodeIds.length) return;
    const next = [...pickedNodeIds];
    const [moved] = next.splice(index, 1);
    if (moved === undefined) return;
    next.splice(targetIndex, 0, moved);
    onPickedNodeIdsChange(next);
  }

  function removePickedNode(nodeId: string): void {
    onPickedNodeIdsChange(pickedNodeIds.filter((id) => id !== nodeId));
  }

  function appendPickedNode(nodeId: string): void {
    if (pickedNodeIds.includes(nodeId)) return;
    onPickedNodeIdsChange([...pickedNodeIds, nodeId]);
    setPickerQuery("");
  }

  async function handleDraft(): Promise<void> {
    if (pickedNodeIds.length < 2 || drafting) return;
    setDrafting(true);
    try {
      const draft = await onDraft(pickedNodeIds);
      if (draft !== null) {
        setTitle(draft.title);
        setNarrative(draft.narrative);
        setHypothesis(draft.hypothesis);
      }
    } finally {
      setDrafting(false);
    }
  }

  async function handleSave(): Promise<void> {
    const trimmedNarrative = narrative.trim();
    if (pickedNodeIds.length < 2 || trimmedNarrative.length === 0 || saving) return;
    setSaving(true);
    try {
      if (editingId !== null) {
        const updatedId = editingId;
        const ok = await onUpdate(updatedId, {
          title: title.trim(),
          narrative: trimmedNarrative,
          hypothesis: hypothesis.trim(),
          node_ids: pickedNodeIds,
        });
        if (ok) {
          resetComposerState();
          onSpotlight(updatedId);
        }
      } else {
        const created = await onCreate({
          ...(title.trim().length > 0 ? { title: title.trim() } : {}),
          narrative: trimmedNarrative,
          ...(hypothesis.trim().length > 0 ? { hypothesis: hypothesis.trim() } : {}),
          node_ids: pickedNodeIds,
        });
        if (created !== null) {
          resetComposerState();
          onSpotlight(created.id);
        }
      }
    } finally {
      setSaving(false);
    }
  }

  async function runMutation(action: () => Promise<void>): Promise<void> {
    if (mutating || busy) return;
    setMutating(true);
    try {
      await action();
    } finally {
      setMutating(false);
    }
  }

  function openResponse(suggestion: Suggestion, status: "accepted" | "rejected"): void {
    setEditingReasonId(null);
    setReasonEditDraft("");
    setRespondingId(suggestion.id);
    setRespondingStatus(status);
    setReasonDraft("");
  }

  function cancelResponse(): void {
    setRespondingId(null);
    setReasonDraft("");
  }

  async function confirmResponse(): Promise<void> {
    const suggestionId = respondingId;
    const reason = reasonDraft.trim();
    if (suggestionId === null || reason.length === 0 || submittingSuggestion) return;
    setSubmittingSuggestion(true);
    try {
      const ok = await onRespondSuggestion(suggestionId, respondingStatus, reason);
      if (ok) {
        setRespondingId(null);
        setReasonDraft("");
        setDecidedOpen(true);
      }
    } finally {
      setSubmittingSuggestion(false);
    }
  }

  function startReasonEdit(suggestion: Suggestion): void {
    setRespondingId(null);
    setReasonDraft("");
    setEditingReasonId(suggestion.id);
    setReasonEditDraft(suggestion.decision_reason ?? "");
  }

  function cancelReasonEdit(): void {
    setEditingReasonId(null);
    setReasonEditDraft("");
  }

  async function saveReasonEdit(): Promise<void> {
    const suggestionId = editingReasonId;
    const reason = reasonEditDraft.trim();
    if (suggestionId === null || reason.length === 0 || updatingReason) return;
    setUpdatingReason(true);
    try {
      const ok = await onUpdateSuggestionReason(suggestionId, reason);
      if (ok) {
        setEditingReasonId(null);
        setReasonEditDraft("");
      }
    } finally {
      setUpdatingReason(false);
    }
  }

  function renderInsightChip(insight: Insight): ReactNode {
    return (
      <button
        key={`insight-chip:${insight.id}`}
        type="button"
        className="suggestion-insight-chip"
        onClick={() => {
          onTabChange("insights");
          onSpotlight(insight.id);
        }}
        title={`Spotlight ${insightLabel(insight)} on the canvas`}
      >
        <Lightbulb size={11} aria-hidden />
        <span className="suggestion-insight-chip-text">Insight: {insightLabel(insight)}</span>
      </button>
    );
  }

  function renderNodeChips(nodeIds: string[]): ReactNode {
    if (nodeIds.length === 0) return null;
    return (
      <div className="insight-step-chips">
        {nodeIds.map((nodeId, index) => (
          <button
            key={`${nodeId}:${index}`}
            type="button"
            className="insight-step-chip suggestion-node-chip"
            onClick={() => onSelectNode(nodeId)}
            title={`Select ${titleOf(nodeId)} on the canvas`}
          >
            <span className="insight-step-chip-title">{titleOf(nodeId)}</span>
          </button>
        ))}
      </div>
    );
  }

  function renderResponseForm(suggestionId: string, status: "accepted" | "rejected"): ReactNode {
    const isAccept = status === "accepted";
    const label = isAccept
      ? "Why accept? (required — helps AI learn)"
      : "Why reject? (required — helps AI learn)";
    const placeholder = isAccept
      ? "e.g. Matches how I actually work — explore this further"
      : "e.g. Too rigid; I prefer looser weekly check-ins";
    const confirmLabel = isAccept ? "Confirm Accept" : "Confirm Reject";
    const statusClass = isAccept ? "is-accept" : "is-reject";
    return (
      <form
        className={`suggestion-reason-form ${statusClass}`}
        onSubmit={(event) => {
          event.preventDefault();
          void confirmResponse();
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          cancelResponse();
        }}
      >
        <label className="suggestion-reason-label" htmlFor={`suggestion-reason-${suggestionId}`}>
          {label}
        </label>
        <textarea
          id={`suggestion-reason-${suggestionId}`}
          className="suggestion-reason-input"
          rows={2}
          autoFocus
          value={reasonDraft}
          onChange={(event) => setReasonDraft(event.target.value)}
          placeholder={placeholder}
        />
        <div className="suggestion-reason-actions">
          <button type="button" className="suggestion-reason-cancel" onClick={cancelResponse}>
            Cancel
          </button>
          <button
            type="submit"
            className={`suggestion-confirm-button ${statusClass}`}
            disabled={reasonDraft.trim().length === 0 || submittingSuggestion}
          >
            {confirmLabel}
          </button>
        </div>
      </form>
    );
  }

  function renderGetSuggestionsButton(): ReactNode {
    return (
      <button
        type="button"
        className="insights-discover-button"
        onClick={() => void onGenerateSuggestions()}
        disabled={generatingSuggestions || graph.nodes.length < 1}
        title={
          graph.nodes.length < 1
            ? "Add at least one card to get suggestions"
            : "Generate suggestions grounded in the board, insights, and past decisions"
        }
      >
        {generatingSuggestions ? (
          <Loader2 size={14} className="spin" aria-hidden />
        ) : (
          <Sparkles size={14} aria-hidden />
        )}
        <span>Get Suggestions</span>
      </button>
    );
  }

  function renderPendingSuggestion(suggestion: Suggestion): ReactNode {
    const linkedInsight =
      suggestion.insight_id !== null ? insightsById.get(suggestion.insight_id) ?? null : null;
    const rationale = suggestion.rationale.trim();
    const isResponding = respondingId === suggestion.id;
    return (
      <article key={suggestion.id} className="suggestion-card">
        <div className="suggestion-card-header">
          <span className={`suggestion-kind-pill is-${suggestion.kind}`}>
            {suggestionKindLabel(suggestion.kind)}
          </span>
          {linkedInsight !== null ? renderInsightChip(linkedInsight) : null}
        </div>
        <div className="suggestion-card-content">
          <h4 className="suggestion-title">{suggestion.title}</h4>
          <p className="suggestion-body">{suggestion.body}</p>
          {rationale.length > 0 ? (
            <p className="suggestion-rationale">
              <span className="suggestion-rationale-label">Why this?</span> {rationale}
            </p>
          ) : null}
        </div>
        {renderNodeChips(suggestion.node_ids)}
        {isResponding ? (
          renderResponseForm(suggestion.id, respondingStatus)
        ) : (
          <div className="suggestion-card-actions">
            <button
              type="button"
              className="suggestion-action-button is-accept"
              onClick={() => openResponse(suggestion, "accepted")}
            >
              <Check size={13} aria-hidden />
              <span>Accept</span>
            </button>
            <button
              type="button"
              className="suggestion-action-button is-reject"
              onClick={() => openResponse(suggestion, "rejected")}
            >
              <X size={13} aria-hidden />
              <span>Reject</span>
            </button>
          </div>
        )}
      </article>
    );
  }

  function renderDecidedSuggestion(suggestion: Suggestion): ReactNode {
    const linkedInsight =
      suggestion.insight_id !== null ? insightsById.get(suggestion.insight_id) ?? null : null;
    const promotedNode =
      suggestion.promoted_node_id !== null ? nodesById.get(suggestion.promoted_node_id) : undefined;
    const promotedActive = promotedNode !== undefined && promotedNode.status === "active";
    const isAccepted = suggestion.status === "accepted";
    const isEditingReason = editingReasonId === suggestion.id;
    const reason = (suggestion.decision_reason ?? "").trim();
    return (
      <article key={suggestion.id} className="suggestion-card is-decided">
        <div className="suggestion-card-header">
          <span className={`suggestion-status-pill ${isAccepted ? "is-accepted" : "is-rejected"}`}>
            {isAccepted ? "Accepted" : "Rejected"}
          </span>
          <span className={`suggestion-kind-pill is-${suggestion.kind}`}>
            {suggestionKindLabel(suggestion.kind)}
          </span>
          {linkedInsight !== null ? renderInsightChip(linkedInsight) : null}
        </div>
        <div className="suggestion-card-content">
          <h4 className="suggestion-title">{suggestion.title}</h4>
          <p className="suggestion-body">{suggestion.body}</p>
        </div>
        <div className="suggestion-reason-box">
          <div className="suggestion-reason-box-header">
            <span className="suggestion-reason-box-label">Your reason</span>
            {!isEditingReason ? (
              <button
                type="button"
                className="suggestion-edit-reason-button"
                onClick={() => startReasonEdit(suggestion)}
                title="Edit your reason"
              >
                <Pencil size={11} aria-hidden />
                <span>Edit</span>
              </button>
            ) : null}
          </div>
          {isEditingReason ? (
            <form
              className="suggestion-reason-form is-edit"
              onSubmit={(event) => {
                event.preventDefault();
                void saveReasonEdit();
              }}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                cancelReasonEdit();
              }}
            >
              <label className="suggestion-reason-label" htmlFor={`suggestion-reason-edit-${suggestion.id}`}>
                Edit your reason (required)
              </label>
              <textarea
                id={`suggestion-reason-edit-${suggestion.id}`}
                className="suggestion-reason-input"
                rows={2}
                autoFocus
                value={reasonEditDraft}
                onChange={(event) => setReasonEditDraft(event.target.value)}
                placeholder="Update your reason..."
              />
              <div className="suggestion-reason-actions">
                <button type="button" className="suggestion-reason-cancel" onClick={cancelReasonEdit}>
                  Cancel
                </button>
                <button
                  type="submit"
                  className="suggestion-confirm-button is-edit"
                  disabled={reasonEditDraft.trim().length === 0 || updatingReason}
                >
                  Save reason
                </button>
              </div>
            </form>
          ) : (
            <p className="suggestion-reason-box-text">
              {reason.length > 0 ? reason : "No reason recorded."}
            </p>
          )}
        </div>
        {renderNodeChips(suggestion.node_ids)}
        <div className="suggestion-card-actions">
          {isAccepted ? (
            promotedActive && suggestion.promoted_node_id !== null ? (
              <button
                type="button"
                className="suggestion-action-button is-open"
                onClick={() => {
                  if (suggestion.promoted_node_id !== null) onSelectNode(suggestion.promoted_node_id);
                }}
              >
                <ArrowUpRight size={13} aria-hidden />
                <span>Open card</span>
              </button>
            ) : (
              <button
                type="button"
                className="suggestion-action-button is-promote"
                onClick={() => void runMutation(() => onPromoteSuggestion(suggestion.id))}
                disabled={busy || mutating}
              >
                <Plus size={13} aria-hidden />
                <span>Turn into card</span>
              </button>
            )
          ) : null}
          <button
            type="button"
            className="suggestion-action-button is-danger"
            onClick={() => void runMutation(() => onDeleteSuggestion(suggestion.id))}
            disabled={busy || mutating}
          >
            <Trash2 size={13} aria-hidden />
            <span>Delete</span>
          </button>
        </div>
      </article>
    );
  }

  function renderInsightCard(insight: Insight, variant: "suggested" | "saved"): ReactNode {
    const isActive = activeInsightId === insight.id;
    const hypothesisText = insight.hypothesis.trim();
    const promotedNode =
      insight.promoted_node_id !== null ? nodesById.get(insight.promoted_node_id) : undefined;
    const promotedActive = promotedNode !== undefined && promotedNode.status === "active";
    const linkedSuggestionCount = suggestions.filter(
      (suggestion) => suggestion.insight_id === insight.id,
    ).length;

    const toggleSpotlight = (): void => {
      onSpotlight(isActive ? null : insight.id);
    };

    return (
      <article
        key={insight.id}
        className={`insight-card${variant === "suggested" ? " is-suggested" : ""}${
          isActive ? " is-spotlighted" : ""
        }`}
      >
        <div
          className="insight-card-headline"
          role="button"
          tabIndex={0}
          aria-pressed={isActive}
          title={isActive ? "Clear spotlight" : "Spotlight on the canvas"}
          onClick={toggleSpotlight}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              toggleSpotlight();
            }
          }}
        >
          {insight.title.trim().length > 0 ? (
            <h4 className="insight-card-title">{insight.title}</h4>
          ) : null}
          <p className="insight-narrative">{insight.narrative}</p>
        </div>

        {hypothesisText.length > 0 ? (
          <div className="insight-hypothesis">
            <HelpCircle size={14} className="insight-hypothesis-icon" aria-hidden />
            <div className="insight-hypothesis-body">
              <span className="insight-hypothesis-label">Hypothesis / Question</span>
              <p className="insight-hypothesis-text">{hypothesisText}</p>
            </div>
          </div>
        ) : null}

        <div className="insight-step-chips">
          {insight.node_ids.map((nodeId, index) => (
            <button
              key={`${insight.id}:${nodeId}:${index}`}
              type="button"
              className="insight-step-chip"
              onClick={() => onSelectNode(nodeId)}
              title={`Select ${titleOf(nodeId)} on the canvas`}
            >
              <span className="insight-step-num">{index + 1}</span>
              <span className="insight-step-chip-title">{titleOf(nodeId)}</span>
            </button>
          ))}
        </div>

        {linkedSuggestionCount > 0 ? (
          <button
            type="button"
            className="insight-suggestions-pill"
            onClick={() => onTabChange("suggestions")}
            title="Open Suggestions tab"
          >
            <MessageSquarePlus size={11} aria-hidden />
            <span>
              {linkedSuggestionCount} suggestion{linkedSuggestionCount === 1 ? "" : "s"}
            </span>
          </button>
        ) : null}

        <div className="insight-card-actions">
          {variant === "saved" && hypothesisText.length > 0 ? (
            promotedActive ? (
              <button
                type="button"
                className="insight-action-button is-promote"
                onClick={() => insight.promoted_node_id !== null && onSelectNode(insight.promoted_node_id)}
              >
                <ArrowUpRight size={13} aria-hidden />
                <span>Open bridging card</span>
              </button>
            ) : (
              <button
                type="button"
                className="insight-action-button is-promote"
                onClick={() => void runMutation(() => onPromote(insight.id))}
                disabled={busy || mutating}
              >
                <Plus size={13} aria-hidden />
                <span>Turn into card</span>
              </button>
            )
          ) : null}
          <button
            type="button"
            className={`insight-action-button${isActive ? " is-active" : ""}`}
            onClick={toggleSpotlight}
            aria-pressed={isActive}
          >
            <Eye size={13} aria-hidden />
            <span>
              {variant === "suggested" ? (isActive ? "Active" : "Spotlight") : isActive ? "Clear" : "Spotlight"}
            </span>
          </button>
          <button
            type="button"
            className="insight-action-button is-suggest-next"
            onClick={() => void onGenerateSuggestions(insight.id)}
            disabled={generatingSuggestions}
            title="Generate suggestions focused on this insight"
          >
            {generatingSuggestions ? (
              <Loader2 size={13} className="spin" aria-hidden />
            ) : (
              <MessageSquarePlus size={13} aria-hidden />
            )}
            <span>Suggest next</span>
          </button>
          {variant === "suggested" ? (
            <button
              type="button"
              className="insight-action-button is-primary"
              onClick={() => void runMutation(async () => { await onUpdate(insight.id, { status: "saved" }); })}
              disabled={busy || mutating}
            >
              <Check size={13} aria-hidden />
              <span>Save</span>
            </button>
          ) : null}
          <button type="button" className="insight-action-button" onClick={() => startEdit(insight)}>
            <Pencil size={13} aria-hidden />
            <span>Edit</span>
          </button>
          <button
            type="button"
            className="insight-action-button is-danger"
            onClick={() => void runMutation(() => onDismiss(insight.id))}
            disabled={busy || mutating}
          >
            <Trash2 size={13} aria-hidden />
            <span>Dismiss</span>
          </button>
        </div>
      </article>
    );
  }

  return (
    <aside className="insights-panel" role="complementary" aria-label="Insights & Suggestions">
      <header className="insights-header">
        <div className="insights-tabs" role="tablist" aria-label="Insights and Suggestions">
          <button
            type="button"
            role="tab"
            id="insights-tab-insights"
            className={`insights-tab${activeTab === "insights" ? " is-active" : ""}`}
            aria-selected={activeTab === "insights"}
            aria-controls="insights-tabpanel-insights"
            onClick={() => onTabChange("insights")}
          >
            <span>Insights</span>
            {suggested.length > 0 ? <span className="insight-badge">{suggested.length}</span> : null}
          </button>
          <button
            type="button"
            role="tab"
            id="insights-tab-suggestions"
            className={`insights-tab${activeTab === "suggestions" ? " is-active" : ""}`}
            aria-selected={activeTab === "suggestions"}
            aria-controls="insights-tabpanel-suggestions"
            onClick={() => onTabChange("suggestions")}
          >
            <span>Suggestions</span>
            {pendingSuggestions.length > 0 ? (
              <span className="insight-badge is-suggested">{pendingSuggestions.length}</span>
            ) : null}
          </button>
        </div>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Close insights">
          <X size={16} aria-hidden />
        </button>
      </header>

      {activeTab === "insights" ? (
        <div
          className="insights-tabpanel"
          id="insights-tabpanel-insights"
          role="tabpanel"
          aria-labelledby="insights-tab-insights"
        >
      <div className="insights-action-bar">
        <button
          type="button"
          className="insights-discover-button"
          onClick={() => void onDiscover()}
          disabled={discovering || graph.nodes.length < 2}
          title={
            graph.nodes.length < 2
              ? "Add at least two cards to find insights"
              : "Find sentence-form patterns and hypotheses"
          }
        >
          {discovering ? (
            <Loader2 size={14} className="spin" aria-hidden />
          ) : (
            <Sparkles size={14} aria-hidden />
          )}
          <span>Find Insights</span>
        </button>
        <button
          type="button"
          className={`insights-new-button${composerOpen ? " is-active" : ""}`}
          onClick={openNewComposer}
          aria-expanded={composerOpen}
        >
          <Plus size={14} aria-hidden />
          <span>New</span>
        </button>
      </div>

      {composerOpen ? (
        <section
          className="insight-composer"
          aria-label={editingId !== null ? "Edit Insight" : "New Insight"}
        >
          <h3 className="insight-composer-title">{editingId !== null ? "Edit Insight" : "New Insight"}</h3>

          <div className="insight-chain-picker">
            <span className="insight-field-label">Thought chain</span>
            {pickedNodeIds.length > 0 ? (
              <ol className="insight-chain-chips">
                {pickedNodeIds.map((nodeId, index) => (
                  <li key={`${nodeId}:${index}`} className="insight-chain-chip">
                    <span className="insight-chain-chip-num">{index + 1}.</span>
                    <span className="insight-chain-chip-title">{titleOf(nodeId)}</span>
                    <button
                      type="button"
                      className="insight-chain-chip-btn"
                      onClick={() => movePickedNode(index, -1)}
                      disabled={index === 0}
                      aria-label={`Move ${titleOf(nodeId)} earlier`}
                      title="Move earlier"
                    >
                      <ArrowUp size={12} aria-hidden />
                    </button>
                    <button
                      type="button"
                      className="insight-chain-chip-btn"
                      onClick={() => movePickedNode(index, 1)}
                      disabled={index === pickedNodeIds.length - 1}
                      aria-label={`Move ${titleOf(nodeId)} later`}
                      title="Move later"
                    >
                      <ArrowDown size={12} aria-hidden />
                    </button>
                    <button
                      type="button"
                      className="insight-chain-chip-btn is-danger"
                      onClick={() => removePickedNode(nodeId)}
                      aria-label={`Remove ${titleOf(nodeId)} from chain`}
                      title="Remove"
                    >
                      <X size={12} aria-hidden />
                    </button>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="insight-chain-hint">Pick at least two thought cards in order.</p>
            )}

            <input
              className="insight-picker-input"
              type="text"
              value={pickerQuery}
              onChange={(event) => setPickerQuery(event.target.value)}
              placeholder="Add a thought card..."
              aria-label="Add a thought card to the chain"
            />
            {pickerMatches.length > 0 ? (
              <div className="insight-picker-results">
                {pickerMatches.map((node) => (
                  <button
                    key={node.id}
                    type="button"
                    className="insight-picker-row"
                    onClick={() => appendPickedNode(node.id)}
                  >
                    <span className="insight-picker-row-title">{node.title}</span>
                    <span className="insight-picker-row-kind">
                      {node.kind === "source" ? "Source" : "Idea"}
                    </span>
                  </button>
                ))}
              </div>
            ) : normalizedQuery.length > 0 ? (
              <p className="insight-picker-empty">No matching cards.</p>
            ) : null}

            <button
              type="button"
              className={`insight-pick-canvas-btn${pickingMode ? " is-active" : ""}`}
              onClick={togglePickingMode}
              aria-pressed={pickingMode}
              title="Click cards on the canvas to add or remove them from the chain"
            >
              <MousePointerClick size={13} aria-hidden />
              <span>{pickingMode ? "Picking on canvas..." : "Pick on canvas"}</span>
            </button>
          </div>

          <button
            type="button"
            className="insight-draft-button"
            onClick={() => void handleDraft()}
            disabled={pickedNodeIds.length < 2 || drafting}
          >
            {drafting ? (
              <Loader2 size={14} className="spin" aria-hidden />
            ) : (
              <Wand2 size={14} aria-hidden />
            )}
            <span>Draft with AI</span>
          </button>

          <form
            className="insight-composer-form"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSave();
            }}
          >
            <label className="insight-field">
              <span className="insight-field-label">Title (optional)</span>
              <input
                className="insight-input"
                type="text"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="e.g. Scattered capture and repeated work"
              />
            </label>
            <label className="insight-field">
              <span className="insight-field-label">Connection sentence</span>
              <textarea
                className="insight-textarea"
                value={narrative}
                onChange={(event) => setNarrative(event.target.value)}
                placeholder="e.g. Saving articles without synthesis leads to re-researching the same decisions."
                rows={3}
              />
            </label>
            <label className="insight-field">
              <span className="insight-field-label">Hypothesis or question (optional)</span>
              <textarea
                className="insight-textarea"
                value={hypothesis}
                onChange={(event) => setHypothesis(event.target.value)}
                placeholder="e.g. Possibly because capture is frictionless while review has no trigger."
                rows={2}
              />
            </label>
            <div className="insight-composer-actions">
              <button type="button" className="ghost-button" onClick={resetComposerState}>
                Cancel
              </button>
              <button
                type="submit"
                className="primary-button"
                disabled={pickedNodeIds.length < 2 || narrative.trim().length === 0 || saving}
              >
                {saving ? "Saving..." : "Save Insight"}
              </button>
            </div>
          </form>
        </section>
      ) : null}

      {suggested.length > 0 ? (
        <section className="insights-section">
          <h3 className="insights-section-kicker">Suggested by AI ({suggested.length})</h3>
          <div className="insights-list">
            {suggested.map((insight) => renderInsightCard(insight, "suggested"))}
          </div>
        </section>
      ) : null}

      {saved.length > 0 ? (
        <section className="insights-section">
          <h3 className="insights-section-kicker">Saved ({saved.length})</h3>
          <div className="insights-list">
            {saved.map((insight) => renderInsightCard(insight, "saved"))}
          </div>
        </section>
      ) : null}

      {suggested.length === 0 && saved.length === 0 && !composerOpen ? (
        <div className="insights-empty">
          <p className="insights-empty-text">
            Connect thoughts into sentence-form patterns and testable hypotheses.
          </p>
          <div className="insights-empty-actions">
            <button
              type="button"
              className="insights-discover-button"
              onClick={() => void onDiscover()}
              disabled={discovering || graph.nodes.length < 2}
            >
              {discovering ? (
                <Loader2 size={14} className="spin" aria-hidden />
              ) : (
                <Sparkles size={14} aria-hidden />
              )}
              <span>Find Insights</span>
            </button>
            <button type="button" className="insights-new-button" onClick={openNewComposer}>
              <Plus size={14} aria-hidden />
              <span>Compose manually</span>
            </button>
          </div>
        </div>
      ) : null}
        </div>
      ) : (
        <div
          className="insights-tabpanel suggestions-tabpanel"
          id="insights-tabpanel-suggestions"
          role="tabpanel"
          aria-labelledby="insights-tab-suggestions"
        >
          <div className="insights-action-bar">{renderGetSuggestionsButton()}</div>
          {pendingSuggestions.length === 0 && decidedSuggestions.length === 0 ? (
            <div className="insights-empty">
              <p className="insights-empty-text">
                Generate AI suggestions grounded in your cards, insights, and past decision reasons.
              </p>
              <div className="insights-empty-actions">{renderGetSuggestionsButton()}</div>
            </div>
          ) : (
            <>
              {pendingSuggestions.length > 0 ? (
                <section className="insights-section">
                  <h3 className="insights-section-kicker">Pending ({pendingSuggestions.length})</h3>
                  <div className="insights-list">
                    {pendingSuggestions.map((suggestion) => renderPendingSuggestion(suggestion))}
                  </div>
                </section>
              ) : null}
              {decidedSuggestions.length > 0 ? (
                <section className="insights-section">
                  <button
                    type="button"
                    className="suggestion-decided-toggle"
                    onClick={() => setDecidedOpen((open) => !open)}
                    aria-expanded={decidedOpen}
                  >
                    {decidedOpen ? (
                      <ChevronDown size={14} aria-hidden />
                    ) : (
                      <ChevronRight size={14} aria-hidden />
                    )}
                    <span>Decided ({decidedSuggestions.length})</span>
                  </button>
                  {decidedOpen ? (
                    <div className="insights-list">
                      {decidedSuggestions.map((suggestion) => renderDecidedSuggestion(suggestion))}
                    </div>
                  ) : null}
                </section>
              ) : null}
            </>
          )}
        </div>
      )}
    </aside>
  );
}
