import {
  Archive,
  BookOpen,
  ExternalLink,
  Globe,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { EdgeStrength, GraphState, NewTaskInput, NodePatch, ResearchBrief, TaskPatch } from "../api";
import { MEDIA_ACCEPT } from "../media";

export type Selection = { type: "node" | "edge" | "cluster"; id: string };

interface InspectorDrawerProps {
  selection: Selection | null;
  graph: GraphState;
  busy: boolean;
  researchEnabled: boolean;
  researchingIds: string[];
  onClose: () => void;
  onSelect: (selection: Selection) => void;
  onSaveNode: (id: string, patch: NodePatch) => void;
  onAttachSource: (nodeId: string, url: string) => Promise<void>;
  onUploadFile: (nodeId: string, file: File) => Promise<void>;
  onArchiveNode: (id: string) => void;
  onDeleteEdge: (id: string) => void;
  onUpdateEdge: (id: string, patch: { strength?: EdgeStrength }) => void;
  onSaveCluster: (id: string, patch: { title?: string; summary?: string }) => void;
  onArchiveCluster: (id: string) => void;
  onCreateTask: (input: NewTaskInput) => Promise<void>;
  onUpdateTask: (id: string, patch: TaskPatch) => Promise<void>;
  onDeleteTask: (id: string) => Promise<void>;
  onResearchNode: (id: string) => Promise<void>;
  onDismissNodeResearch: (id: string, removeSources: boolean) => Promise<void>;
  onResearchCluster: (id: string) => Promise<void>;
  onDismissClusterResearch: (id: string, removeSources: boolean) => Promise<void>;
}

function prettyRelation(relation: string): string {
  return relation.replaceAll("_", " ");
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

interface ResearchBriefSectionProps {
  brief: ResearchBrief | null;
  researching: boolean;
  researchEnabled: boolean;
  graph: GraphState;
  onResearch: () => Promise<void>;
  onDismiss: (removeSources: boolean) => Promise<void>;
  onSelect: (selection: Selection) => void;
}

function ResearchBriefSection({
  brief,
  researching,
  researchEnabled,
  graph,
  onResearch,
  onDismiss,
  onSelect,
}: ResearchBriefSectionProps) {
  const [pending, setPending] = useState<"research" | "dismiss" | "dismiss-sources" | null>(null);
  const isResearching = researching || pending === "research";
  const researchDisabled = !researchEnabled;
  const researchTitle = researchDisabled ? "Configure SEARXNG_URL to enable research" : undefined;

  async function runAction(
    kind: "research" | "dismiss" | "dismiss-sources",
    action: () => Promise<void>,
  ): Promise<void> {
    if (pending !== null) return;
    setPending(kind);
    try {
      await action();
    } catch {
      // Board handlers report failures via toast.
    } finally {
      setPending(null);
    }
  }

  const ready = brief?.status === "ready";
  const muted = brief?.status === "skipped" || brief?.status === "error";
  const citationCount = brief?.citations.length ?? 0;

  return (
    <section className="drawer-section research-brief-section">
      <div className="research-brief-header">
        <h4 className="section-title">Research brief</h4>
        <div className="research-brief-header-actions">
          {isResearching ? (
            <button type="button" className="ghost-button research-action-button" disabled>
              <Loader2 size={12} className="spin" aria-hidden />
              <span>Researching…</span>
            </button>
          ) : brief !== null ? (
            <>
              <span className="research-action-wrap" title={researchTitle}>
                <button
                  type="button"
                  className="ghost-button research-action-button"
                  onClick={() => void runAction("research", onResearch)}
                  disabled={researchDisabled || pending !== null}
                  title={researchTitle}
                >
                  <RefreshCw size={12} aria-hidden />
                  <span>Re-run</span>
                </button>
              </span>
              <button
                type="button"
                className="ghost-button research-action-button research-remove-button"
                onClick={() => void runAction("dismiss", () => onDismiss(false))}
                disabled={pending !== null || researching}
              >
                <span>Remove</span>
              </button>
            </>
          ) : (
            <span className="research-action-wrap" title={researchTitle}>
              <button
                type="button"
                className="ghost-button research-action-button"
                onClick={() => void runAction("research", onResearch)}
                disabled={researchDisabled || pending !== null}
                title={researchTitle}
              >
                <BookOpen size={12} aria-hidden />
                <span>Research</span>
              </button>
            </span>
          )}
        </div>
      </div>

      {ready && brief !== null ? (
        <div className="research-brief-card">
          <div className="research-brief-meta">
            <span className="research-kicker">
              AI research · grounded in {citationCount} {citationCount === 1 ? "source" : "sources"}
            </span>
            <span className="research-timestamp">{formatTimestamp(brief.generated_at)}</span>
          </div>
          {brief.summary.trim().length > 0 ? <p className="research-summary">{brief.summary}</p> : null}

          {brief.solutions.length > 0 ? (
            <div className="research-block">
              <h5 className="research-block-title">Solutions &amp; approaches</h5>
              <ul className="research-solution-list">
                {brief.solutions.map((solution, index) => (
                  <li key={`${solution.title}-${index}`} className="research-solution-item">
                    <h6 className="research-solution-title">{solution.title}</h6>
                    <p className="research-solution-summary">{solution.summary}</p>
                    {solution.tradeoffs.trim().length > 0 ? (
                      <p className="research-solution-tradeoffs">
                        <span className="research-tradeoffs-label">Tradeoffs:</span> {solution.tradeoffs}
                      </p>
                    ) : null}
                    {solution.citation_urls.length > 0 ? (
                      <div className="research-solution-citations">
                        {solution.citation_urls.map((url) => (
                          <a
                            key={url}
                            className="research-citation-pill"
                            href={url}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {hostnameOf(url)}
                          </a>
                        ))}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {brief.citations.length > 0 ? (
            <div className="research-block">
              <h5 className="research-block-title">Vetted sources</h5>
              <ul className="research-citation-list">
                {brief.citations.map((citation, index) => {
                  const cardNode = citation.node_id
                    ? graph.nodes.find((item) => item.id === citation.node_id && item.status === "active")
                    : undefined;
                  return (
                    <li key={`${citation.url}-${index}`} className="research-citation-item">
                      <div className="research-citation-head">
                        <a
                          className="research-citation-title"
                          href={citation.url}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <span>{citation.title}</span>
                          <ExternalLink size={11} aria-hidden />
                        </a>
                        <span className="research-citation-domain">{citation.domain}</span>
                      </div>
                      {citation.why_relevant.trim().length > 0 ? (
                        <p className="research-citation-why">{citation.why_relevant}</p>
                      ) : null}
                      {cardNode ? (
                        <div className="research-citation-actions">
                          <button
                            type="button"
                            className="ghost-button research-action-button research-open-card"
                            onClick={() => onSelect({ type: "node", id: cardNode.id })}
                          >
                            Open card
                          </button>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          <div className="research-actions-row">
            <button
              type="button"
              className="ghost-button research-action-button"
              onClick={() => void runAction("dismiss", () => onDismiss(false))}
              disabled={pending !== null || researching}
            >
              Remove brief
            </button>
            {brief.auto_added_source_ids.length > 0 ? (
              <button
                type="button"
                className="ghost-button research-action-button research-remove-sources-button"
                onClick={() => void runAction("dismiss-sources", () => onDismiss(true))}
                disabled={pending !== null || researching}
              >
                Remove brief &amp; sources
              </button>
            ) : null}
          </div>
        </div>
      ) : muted && brief !== null ? (
        <div className="research-brief-card research-brief-muted">
          <div className="research-brief-meta">
            <span className="research-kicker research-kicker-muted">
              {brief.status === "error" ? "AI research failed" : "AI research skipped"}
            </span>
            <span className="research-timestamp">{formatTimestamp(brief.generated_at)}</span>
          </div>
          <p className="research-status-message">
            {brief.status === "error"
              ? brief.error ?? (brief.summary.trim().length > 0 ? brief.summary : "Research failed.")
              : brief.summary.trim().length > 0
                ? brief.summary
                : "No high-signal sources were found for this idea."}
          </p>
          <div className="research-actions-row">
            <button
              type="button"
              className="ghost-button research-action-button"
              onClick={() => void runAction("dismiss", () => onDismiss(false))}
              disabled={pending !== null || researching}
            >
              Dismiss
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

export function InspectorDrawer({
  selection,
  graph,
  busy,
  researchEnabled,
  researchingIds,
  onClose,
  onSelect,
  onSaveNode,
  onAttachSource,
  onUploadFile,
  onArchiveNode,
  onDeleteEdge,
  onUpdateEdge,
  onSaveCluster,
  onArchiveCluster,
  onCreateTask,
  onUpdateTask,
  onDeleteTask,
  onResearchNode,
  onDismissNodeResearch,
  onResearchCluster,
  onDismissClusterResearch,
}: InspectorDrawerProps) {
  const node = selection?.type === "node" ? graph.nodes.find((item) => item.id === selection.id) : undefined;
  const cluster =
    selection?.type === "cluster" ? graph.clusters.find((item) => item.id === selection.id) : undefined;
  const edge = selection?.type === "edge" ? graph.edges.find((item) => item.id === selection.id) : undefined;

  const [nodeTitle, setNodeTitle] = useState("");
  const [nodeBody, setNodeBody] = useState("");
  const [nodeClusterId, setNodeClusterId] = useState("");
  const [nodePinned, setNodePinned] = useState(false);
  const [nodeThemes, setNodeThemes] = useState<string[]>([]);
  const [themeDraft, setThemeDraft] = useState("");
  const [sourceUrlDraft, setSourceUrlDraft] = useState("");
  const [taskDraft, setTaskDraft] = useState("");
  const [taskFilter, setTaskFilter] = useState<"all" | "todo" | "done" | "deleted">("all");
  const [taskBusy, setTaskBusy] = useState(false);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  const [clusterTitle, setClusterTitle] = useState("");
  const [clusterSummary, setClusterSummary] = useState("");

  useEffect(() => {
    if (!node) return;
    setNodeTitle(node.title);
    setNodeBody(node.body);
    setNodeClusterId(node.cluster_id ?? "");
    setNodePinned(node.pinned);
    setNodeThemes(node.themes);
    setThemeDraft("");
    setSourceUrlDraft("");
  }, [node?.id, node?.title, node?.body, node?.cluster_id, node?.pinned, node?.themes]);

  useEffect(() => {
    if (!cluster) return;
    setClusterTitle(cluster.title);
    setClusterSummary(cluster.summary);
  }, [cluster?.id, cluster?.title, cluster?.summary]);

  useEffect(() => {
    setTaskDraft("");
    setTaskFilter("all");
  }, [node?.id]);

  if (!selection) return null;

  const titleOf = (id: string): string => graph.nodes.find((item) => item.id === id)?.title ?? "(archived idea)";
  const nodeEdges = node ? graph.edges.filter((item) => item.from_node_id === node.id || item.to_node_id === node.id) : [];
  const captures = node ? graph.captures.filter((item) => node.capture_ids.includes(item.id)) : [];
  const members = cluster ? graph.nodes.filter((item) => item.cluster_id === cluster.id) : [];
  const linkedSourceNodes =
    node && node.kind !== "source"
      ? graph.nodes.filter(
          (candidate) =>
            candidate.kind === "source" &&
            nodeEdges.some(
              (item) =>
                (item.from_node_id === node.id && item.to_node_id === candidate.id) ||
                (item.to_node_id === node.id && item.from_node_id === candidate.id),
            ),
        )
      : [];
  const sourceMeta = node?.kind === "source" ? node.source : null;
  const isRead = sourceMeta?.read === true;
  const linkedTasks = node ? graph.tasks.filter((task) => task.linked_node_ids.includes(node.id)) : [];
  const taskStatusCounts = {
    todo: linkedTasks.filter((task) => task.status === "todo").length,
    done: linkedTasks.filter((task) => task.status === "done").length,
    deleted: linkedTasks.filter((task) => task.status === "deleted").length,
  };
  const visibleLinkedTasks = linkedTasks.filter((task) => taskFilter === "all" || task.status === taskFilter);

  async function runTaskMutation(action: () => Promise<void>): Promise<void> {
    if (taskBusy) return;
    setTaskBusy(true);
    try {
      await action();
    } finally {
      setTaskBusy(false);
    }
  }

  const heading =
    selection.type === "node"
      ? node?.kind === "source"
        ? "Source"
        : "Idea"
      : selection.type === "edge"
        ? "Link"
        : "Cluster";

  function addTheme(): void {
    const theme = themeDraft.trim();
    if (theme.length === 0) return;
    if (nodeThemes.some((existing) => existing.toLowerCase() === theme.toLowerCase())) {
      setThemeDraft("");
      return;
    }
    setNodeThemes([...nodeThemes, theme]);
    setThemeDraft("");
  }

  return (
    <div className="drawer-backdrop" onClick={onClose} role="presentation">
      <aside className="drawer" role="dialog" aria-label={`${heading} inspector`} onClick={(event) => event.stopPropagation()}>
        <header className="drawer-header">
          <span className="drawer-kicker">{heading}</span>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close inspector">
            <X size={16} aria-hidden />
          </button>
        </header>

        {selection.type === "node" ? (
          node ? (
            <>
              {node.kind === "source" && sourceMeta ? (
                <section className="drawer-section source-preview-section">
                  {sourceMeta.media_kind === "image" ? (
                    <a
                      className="inspector-source-image-link"
                      href={sourceMeta.url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <img
                        className="inspector-source-image"
                        src={sourceMeta.image_url ?? sourceMeta.url}
                        alt={node.title}
                        loading="lazy"
                        onError={(event) => {
                          event.currentTarget.style.display = "none";
                        }}
                      />
                    </a>
                  ) : sourceMeta.media_kind === "pdf" ? (
                    <div className="media-pdf-wrap">
                      <iframe className="media-pdf-preview" src={sourceMeta.url} title={node.title} />
                      <a
                        className="media-open-link"
                        href={sourceMeta.url}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Open PDF in new tab
                      </a>
                    </div>
                  ) : sourceMeta.media_kind === "audio" ? (
                    <audio controls className="media-audio" src={sourceMeta.url} />
                  ) : sourceMeta.media_kind === "video" ? (
                    <video controls className="media-video" src={sourceMeta.url} />
                  ) : sourceMeta.image_url ? (
                    <img
                      className="inspector-source-image"
                      src={sourceMeta.image_url}
                      alt=""
                      loading="lazy"
                      onError={(event) => {
                        event.currentTarget.style.display = "none";
                      }}
                    />
                  ) : null}
                  <div className="inspector-source-url-row">
                    {sourceMeta.favicon_url ? (
                      <img
                        className="inspector-source-favicon"
                        src={sourceMeta.favicon_url}
                        alt=""
                        loading="lazy"
                        onError={(event) => {
                          event.currentTarget.style.display = "none";
                        }}
                      />
                    ) : (
                      <Globe size={13} aria-hidden />
                    )}
                    <a
                      className="inspector-source-url"
                      href={sourceMeta.url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {sourceMeta.url}
                    </a>
                  </div>
                  <div className="inspector-source-meta-row">
                    <span className="source-domain">{sourceMeta.domain}</span>
                    {sourceMeta.site_name ? <span className="source-site-name">{sourceMeta.site_name}</span> : null}
                    {sourceMeta.fetch_error ? (
                      <span className="source-fetch-error-badge">Fetch failed: {sourceMeta.fetch_error}</span>
                    ) : null}
                  </div>
                  <div className="source-read-row">
                    <span className={`source-read-state${isRead ? " is-read" : ""}`}>
                      {isRead ? "Read" : "Unread"}
                    </span>
                    <button
                      type="button"
                      className="ghost-button read-toggle-button"
                      onClick={() => onSaveNode(node.id, { source_read: !isRead })}
                      disabled={busy}
                    >
                      {isRead ? "Mark unread" : "Mark as read"}
                    </button>
                  </div>
                </section>
              ) : null}

              <form
                className="drawer-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  onSaveNode(node.id, {
                    title: nodeTitle,
                    body: nodeBody,
                    cluster_id: nodeClusterId.length > 0 ? nodeClusterId : null,
                    themes: nodeThemes,
                    pinned: nodePinned,
                  });
                }}
              >
                <label className="field-label" htmlFor="node-title">
                  Title
                </label>
                <input
                  id="node-title"
                  className="field-input"
                  value={nodeTitle}
                  onChange={(event) => setNodeTitle(event.target.value)}
                />
                <label className="field-label" htmlFor="node-body">
                  {node.kind === "source" ? "Notes / summary" : "Body"}
                </label>
                <textarea
                  id="node-body"
                  className="field-input field-textarea"
                  rows={5}
                  value={nodeBody}
                  onChange={(event) => setNodeBody(event.target.value)}
                />
                <label className="field-label" htmlFor="node-cluster">
                  Cluster
                </label>
                <select
                  id="node-cluster"
                  className="field-input"
                  value={nodeClusterId}
                  onChange={(event) => setNodeClusterId(event.target.value)}
                >
                  <option value="">None</option>
                  {graph.clusters.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.title}
                    </option>
                  ))}
                </select>
                <span className="field-label" id="node-themes-label">
                  Themes
                </span>
                <div className="theme-editor" role="group" aria-labelledby="node-themes-label">
                  {nodeThemes.length === 0 ? (
                    <p className="field-hint">No themes yet.</p>
                  ) : (
                    <div className="theme-chip-row">
                      {nodeThemes.map((theme) => (
                        <button
                          key={theme}
                          type="button"
                          className="theme-chip theme-chip-editable"
                          onClick={() => setNodeThemes(nodeThemes.filter((existing) => existing !== theme))}
                          aria-label={`Remove ${theme}`}
                        >
                          <span>{theme}</span>
                          <span className="theme-chip-remove" aria-hidden>
                            ×
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                  <input
                    className="field-input theme-input"
                    type="text"
                    value={themeDraft}
                    onChange={(event) => setThemeDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        addTheme();
                      }
                    }}
                    placeholder="Add theme, press Enter"
                    aria-label="Add theme"
                  />
                </div>
                <label className="toggle-row">
                  <input
                    type="checkbox"
                    checked={nodePinned}
                    onChange={(event) => setNodePinned(event.target.checked)}
                  />
                  <span>Pinned in place</span>
                </label>
                <div className="drawer-form-actions">
                  <button type="submit" className="primary-button" disabled={busy}>
                    Save
                  </button>
                </div>
              </form>

              {node.kind === "idea" ? (
                <ResearchBriefSection
                  key={node.id}
                  brief={node.research ?? null}
                  researching={researchingIds.includes(node.id)}
                  researchEnabled={researchEnabled}
                  graph={graph}
                  onResearch={() => onResearchNode(node.id)}
                  onDismiss={(removeSources) => onDismissNodeResearch(node.id, removeSources)}
                  onSelect={onSelect}
                />
              ) : null}

              <section className="drawer-section">
                <h4 className="section-title">Connected ideas</h4>
                {nodeEdges.length === 0 ? (
                  <p className="drawer-empty">No links yet. Drag from a card handle to connect.</p>
                ) : (
                  <ul className="connected-list">
                    {nodeEdges.map((item) => {
                      const neighborId = item.from_node_id === node.id ? item.to_node_id : item.from_node_id;
                      return (
                        <li key={item.id} className="connected-item">
                          <button
                            type="button"
                            className="connected-title"
                            onClick={() => onSelect({ type: "node", id: neighborId })}
                          >
                            <span className={`relation-badge relation-${item.relation}`}>{prettyRelation(item.relation)}</span>
                            <span className="connected-text">{titleOf(neighborId)}</span>
                          </button>
                          <span className="connected-reason" title={item.reason}>
                            {item.reason.length > 0 ? item.reason : "—"}
                          </span>
                          <button
                            type="button"
                            className="icon-button icon-button-danger"
                            aria-label="Delete link"
                            onClick={() => onDeleteEdge(item.id)}
                          >
                            <Trash2 size={14} aria-hidden />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              {node.kind !== "source" ? (
                <section className="drawer-section">
                  <h4 className="section-title">Sources</h4>
                  {linkedSourceNodes.length === 0 ? (
                    <p className="drawer-empty">No sources attached yet.</p>
                  ) : (
                    <ul className="inspector-source-list">
                      {linkedSourceNodes.map((sourceNode) => (
                        <li key={sourceNode.id} className="inspector-source-card">
                          {sourceNode.source?.image_url ? (
                            <img
                              className="inspector-source-card-thumb"
                              src={sourceNode.source.image_url}
                              alt=""
                              loading="lazy"
                              onError={(event) => {
                                event.currentTarget.style.display = "none";
                              }}
                            />
                          ) : null}
                          <div className="inspector-source-card-body">
                            <button
                              type="button"
                              className="inspector-source-card-main"
                              onClick={() => onSelect({ type: "node", id: sourceNode.id })}
                            >
                              <span className="inspector-source-card-domain">
                                {sourceNode.source?.favicon_url ? (
                                  <img
                                    className="inspector-source-card-favicon"
                                    src={sourceNode.source.favicon_url}
                                    alt=""
                                    loading="lazy"
                                    onError={(event) => {
                                      event.currentTarget.style.display = "none";
                                    }}
                                  />
                                ) : (
                                  <Globe size={12} aria-hidden />
                                )}
                                {sourceNode.source?.domain ?? "link"}
                              </span>
                              <span className="inspector-source-card-title">{sourceNode.title}</span>
                            </button>
                            {sourceNode.source?.url ? (
                              <a
                                className="source-open-link"
                                href={sourceNode.source.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                aria-label="Open source in a new tab"
                              >
                                <ExternalLink size={13} aria-hidden />
                              </a>
                            ) : null}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="source-attach-tools">
                    <form
                      className="source-attach-form"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const url = sourceUrlDraft.trim();
                        if (url.length === 0 || busy) return;
                        void onAttachSource(node.id, url).then(() => setSourceUrlDraft(""));
                      }}
                    >
                      <input
                        className="field-input source-attach-input"
                        type="text"
                        value={sourceUrlDraft}
                        onChange={(event) => setSourceUrlDraft(event.target.value)}
                        placeholder="Paste URL to attach source..."
                        aria-label="Attach source URL"
                      />
                      <button
                        type="submit"
                        className="primary-button source-attach-button"
                        disabled={busy || sourceUrlDraft.trim().length === 0}
                      >
                        Add
                      </button>
                    </form>
                    <button
                      type="button"
                      className="ghost-button source-upload-button"
                      onClick={() => uploadInputRef.current?.click()}
                      disabled={busy}
                    >
                      <Upload size={13} aria-hidden />
                      <span>Upload file</span>
                    </button>
                    <input
                      ref={uploadInputRef}
                      className="hidden-file-input"
                      type="file"
                      accept={MEDIA_ACCEPT}
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        event.target.value = "";
                        if (file && !busy) void onUploadFile(node.id, file);
                      }}
                      aria-hidden
                      tabIndex={-1}
                    />
                  </div>
                </section>
              ) : null}

              <section className="drawer-section">
                <h4 className="section-title">Linked tasks</h4>
                <form
                  className="inspector-task-add-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const title = taskDraft.trim();
                    if (title.length === 0 || taskBusy) return;
                    void runTaskMutation(async () => {
                      await onCreateTask({ title, linked_node_ids: [node.id] });
                      setTaskDraft("");
                    });
                  }}
                >
                  <input
                    className="field-input inspector-task-input"
                    type="text"
                    value={taskDraft}
                    onChange={(event) => setTaskDraft(event.target.value)}
                    placeholder="Add task for this item..."
                    aria-label="Add task for this item"
                  />
                  <button
                    type="submit"
                    className="primary-button inspector-task-add-button"
                    disabled={taskBusy || taskDraft.trim().length === 0}
                  >
                    Add
                  </button>
                </form>
                <div className="task-filter-row" role="group" aria-label="Filter linked tasks">
                  {(["all", "todo", "done", "deleted"] as const).map((filter) => {
                    const label =
                      filter === "all" ? "All" : filter === "todo" ? "To Do" : filter === "done" ? "Done" : "Deleted";
                    const count =
                      filter === "all"
                        ? linkedTasks.length
                        : filter === "todo"
                          ? taskStatusCounts.todo
                          : filter === "done"
                            ? taskStatusCounts.done
                            : taskStatusCounts.deleted;
                    return (
                      <button
                        key={filter}
                        type="button"
                        className={`task-filter-chip${taskFilter === filter ? " is-active" : ""}`}
                        onClick={() => setTaskFilter(filter)}
                        aria-pressed={taskFilter === filter}
                      >
                        {label} ({count})
                      </button>
                    );
                  })}
                </div>
                {visibleLinkedTasks.length === 0 ? (
                  <p className="drawer-empty">No matching linked tasks.</p>
                ) : (
                  <ul className="inspector-task-list">
                    {visibleLinkedTasks.map((task) => (
                      <li
                        key={task.id}
                        className={`inspector-task-row${task.status === "done" ? " is-done" : ""}${
                          task.status === "deleted" ? " is-deleted" : ""
                        }`}
                      >
                        {task.status === "deleted" ? (
                          <>
                            <span className="inspector-task-title">{task.title}</span>
                            <button
                              type="button"
                              className="ghost-button inspector-task-button"
                              onClick={() => void runTaskMutation(() => onUpdateTask(task.id, { status: "todo" }))}
                              disabled={taskBusy}
                            >
                              <RotateCcw size={12} aria-hidden />
                              <span>Restore</span>
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className={`task-check${task.status === "done" ? " is-checked" : ""}`}
                              aria-label={
                                task.status === "todo" ? `Mark ${task.title} done` : `Mark ${task.title} not done`
                              }
                              onClick={() =>
                                void runTaskMutation(() =>
                                  onUpdateTask(task.id, { status: task.status === "todo" ? "done" : "todo" }),
                                )
                              }
                              disabled={taskBusy}
                            >
                              {task.status === "done" ? <span aria-hidden>✓</span> : null}
                            </button>
                            <span className={`inspector-task-title${task.status === "done" ? " is-done" : ""}`}>
                              {task.title}
                            </span>
                            <button
                              type="button"
                              className="icon-button icon-button-danger inspector-task-delete"
                              aria-label={`Delete ${task.title}`}
                              onClick={() => void runTaskMutation(() => onDeleteTask(task.id))}
                              disabled={taskBusy}
                            >
                              <Trash2 size={13} aria-hidden />
                            </button>
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="drawer-section">
                <h4 className="section-title">Source captures</h4>
                {captures.length === 0 ? (
                  <p className="drawer-empty">No capture text attached.</p>
                ) : (
                  <ul className="capture-list">
                    {captures.map((capture) => (
                      <li key={capture.id} className="capture-item">
                        <div className="capture-meta">
                          <span className={`source-badge source-${capture.source}`}>{capture.source}</span>
                          <span className="capture-time">{formatTimestamp(capture.created_at)}</span>
                        </div>
                        <blockquote className="capture-text">{capture.raw_text}</blockquote>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {node.kind === "source" && sourceMeta ? (
                <section className="drawer-section">
                  <details
                    className="source-archived-text"
                    open={sourceMeta.media_kind === "text" ? true : undefined}
                  >
                    <summary className="section-title">Archived readable text</summary>
                    <div className="archived-text-reader">
                      {sourceMeta.extracted_text ? sourceMeta.extracted_text : "No readable text extracted."}
                    </div>
                  </details>
                </section>
              ) : null}

              <div className="drawer-footer">
                <button type="button" className="danger-button" onClick={() => onArchiveNode(node.id)} disabled={busy}>
                  <Archive size={15} aria-hidden />
                  <span>Archive node</span>
                </button>
              </div>
            </>
          ) : (
            <p className="drawer-empty">This idea is archived or no longer on the board.</p>
          )
        ) : null}

        {selection.type === "edge" ? (
          edge ? (
            <>
              <section className="drawer-section">
                <h4 className="section-title">
                  {titleOf(edge.from_node_id)} <span className="edge-arrow">→</span> {titleOf(edge.to_node_id)}
                </h4>
                <p className="edge-detail">
                  <span className={`relation-badge relation-${edge.relation}`}>{prettyRelation(edge.relation)}</span>
                </p>
                <p className="edge-reason">{edge.reason.length > 0 ? edge.reason : "No reason recorded."}</p>
                <div className="edge-strength-block">
                  <span className="field-label" id="edge-strength-label">
                    Strength
                  </span>
                  <div className="edge-strength-group" role="group" aria-labelledby="edge-strength-label">
                    {(
                      [
                        { value: 1, label: "Loose" },
                        { value: 2, label: "Moderate" },
                        { value: 3, label: "Strong" },
                      ] as const
                    ).map(({ value, label }) => {
                      const active = (edge.strength ?? 2) === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          className={`edge-strength-button${active ? " is-active" : ""}`}
                          data-strength={value}
                          aria-pressed={active}
                          onClick={() => {
                            if (!active) onUpdateEdge(edge.id, { strength: value });
                          }}
                          disabled={busy}
                        >
                          <span className="edge-strength-bar" aria-hidden />
                          <span>{label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </section>
              <div className="drawer-footer">
                <button type="button" className="danger-button" onClick={() => onDeleteEdge(edge.id)} disabled={busy}>
                  <Trash2 size={15} aria-hidden />
                  <span>Delete link</span>
                </button>
              </div>
            </>
          ) : (
            <p className="drawer-empty">This link no longer exists.</p>
          )
        ) : null}

        {selection.type === "cluster" ? (
          cluster ? (
            <>
              <form
                className="drawer-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  onSaveCluster(cluster.id, { title: clusterTitle, summary: clusterSummary });
                }}
              >
                <label className="field-label" htmlFor="cluster-title">
                  Title
                </label>
                <input
                  id="cluster-title"
                  className="field-input"
                  value={clusterTitle}
                  onChange={(event) => setClusterTitle(event.target.value)}
                />
                <label className="field-label" htmlFor="cluster-summary">
                  Summary
                </label>
                <textarea
                  id="cluster-summary"
                  className="field-input field-textarea"
                  rows={4}
                  value={clusterSummary}
                  onChange={(event) => setClusterSummary(event.target.value)}
                />
                <div className="drawer-form-actions">
                  <button type="submit" className="primary-button" disabled={busy}>
                    Save
                  </button>
                </div>
              </form>

              <ResearchBriefSection
                key={cluster.id}
                brief={cluster.research ?? null}
                researching={researchingIds.includes(cluster.id)}
                researchEnabled={researchEnabled}
                graph={graph}
                onResearch={() => onResearchCluster(cluster.id)}
                onDismiss={(removeSources) => onDismissClusterResearch(cluster.id, removeSources)}
                onSelect={onSelect}
              />

              <section className="drawer-section">
                <h4 className="section-title">Members</h4>
                {members.length === 0 ? (
                  <p className="drawer-empty">No ideas in this cluster.</p>
                ) : (
                  <ul className="member-list">
                    {members.map((member) => (
                      <li key={member.id}>
                        <button
                          type="button"
                          className="member-item"
                          onClick={() => onSelect({ type: "node", id: member.id })}
                        >
                          {member.title}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <div className="drawer-footer">
                <button
                  type="button"
                  className="danger-button"
                  onClick={() => onArchiveCluster(cluster.id)}
                  disabled={busy}
                >
                  <Archive size={15} aria-hidden />
                  <span>Archive cluster</span>
                </button>
              </div>
            </>
          ) : (
            <p className="drawer-empty">This cluster no longer exists.</p>
          )
        ) : null}
      </aside>
    </div>
  );
}
