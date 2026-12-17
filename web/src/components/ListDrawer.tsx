import { Circle, CircleCheck, ExternalLink, Globe, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { GraphState, MindNode, SourceMeta } from "../api";

interface ListDrawerProps {
  open: boolean;
  graph: GraphState;
  onClose: () => void;
  onSelectNode: (id: string) => void;
  onToggleSourceRead: (nodeId: string, read: boolean) => Promise<void> | void;
}

function SourceMedia({ source }: { source: SourceMeta | null }) {
  const [thumbFailed, setThumbFailed] = useState(false);
  const [faviconFailed, setFaviconFailed] = useState(false);

  useEffect(() => {
    setThumbFailed(false);
    setFaviconFailed(false);
  }, [source?.image_url, source?.favicon_url]);

  if (source?.image_url && !thumbFailed) {
    return (
      <img
        className="list-source-thumb"
        src={source.image_url}
        alt=""
        loading="lazy"
        onError={() => setThumbFailed(true)}
      />
    );
  }
  if (source?.favicon_url && !faviconFailed) {
    return (
      <img
        className="list-source-favicon"
        src={source.favicon_url}
        alt=""
        loading="lazy"
        onError={() => setFaviconFailed(true)}
      />
    );
  }
  return (
    <span className="list-source-icon" aria-hidden>
      <Globe size={15} />
    </span>
  );
}

export function ListDrawer({ open, graph, onClose, onSelectNode, onToggleSourceRead }: ListDrawerProps) {
  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<"all" | "unread" | "read">("all");
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSourceFilter("all");
    const timer = setTimeout(() => searchInputRef.current?.focus(), 30);
    return () => clearTimeout(timer);
  }, [open]);

  const clustersById = useMemo(
    () => new Map(graph.clusters.map((cluster) => [cluster.id, cluster] as const)),
    [graph.clusters],
  );
  const capturesById = useMemo(
    () => new Map(graph.captures.map((capture) => [capture.id, capture.raw_text] as const)),
    [graph.captures],
  );
  const linkedIdeaCounts = useMemo(() => {
    const ideasById = new Map(
      graph.nodes.filter((node) => node.kind !== "source").map((node) => [node.id, node] as const),
    );
    const counts = new Map<string, Set<string>>();
    const addLink = (ideaId: string, sourceId: string): void => {
      if (!ideasById.has(ideaId)) return;
      const set = counts.get(sourceId) ?? new Set<string>();
      set.add(ideaId);
      counts.set(sourceId, set);
    };
    for (const edge of graph.edges) {
      if (ideasById.has(edge.from_node_id)) addLink(edge.from_node_id, edge.to_node_id);
      if (ideasById.has(edge.to_node_id)) addLink(edge.to_node_id, edge.from_node_id);
    }
    return counts;
  }, [graph.nodes, graph.edges]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matches = (node: MindNode): boolean => {
      if (needle.length === 0) return true;
      const clusterTitle = node.cluster_id ? clustersById.get(node.cluster_id)?.title ?? "" : "";
      const captureTexts = node.capture_ids.map((id) => capturesById.get(id) ?? "");
      const source = node.kind === "source" ? node.source : null;
      const parts = [
        node.title,
        node.body,
        ...node.themes,
        clusterTitle,
        ...captureTexts,
        ...(source
          ? [
              source.url,
              source.domain,
              source.description ?? "",
              source.extracted_text ?? "",
              source.site_name ?? "",
            ]
          : []),
      ];
      return parts.some((part) => part.toLowerCase().includes(needle));
    };
    const ideas: MindNode[] = [];
    const sources: MindNode[] = [];
    for (const node of graph.nodes) {
      if (!matches(node)) continue;
      if (node.kind === "source") {
        const isRead = node.source?.read === true;
        if (sourceFilter === "unread" && isRead) continue;
        if (sourceFilter === "read" && !isRead) continue;
        sources.push(node);
      } else {
        ideas.push(node);
      }
    }
    return { ideas, sources };
  }, [graph.nodes, query, clustersById, capturesById, sourceFilter]);

  if (!open) return null;

  return (
    <div className="drawer-backdrop list-drawer-backdrop" onClick={onClose} role="presentation">
      <aside
        className="drawer list-drawer"
        role="dialog"
        aria-label="Ideas and sources list"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="drawer-header">
          <span className="drawer-kicker">List</span>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close list">
            <X size={16} aria-hidden />
          </button>
        </header>

        <div className="list-search-wrap">
          <Search size={14} className="list-search-icon" aria-hidden />
          <input
            ref={searchInputRef}
            className="field-input list-search"
            type="text"
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search ideas, sources, themes, archived text..."
            aria-label="Search ideas and sources"
          />
        </div>

        <section className="list-section">
          <h4 className="section-title">Ideas ({filtered.ideas.length})</h4>
          {filtered.ideas.length === 0 ? (
            <p className="drawer-empty">No matching ideas.</p>
          ) : (
            <ul className="list-rows">
              {filtered.ideas.map((node) => {
                const clusterTitle = node.cluster_id ? clustersById.get(node.cluster_id)?.title ?? "" : "";
                const visibleThemes = node.themes.slice(0, 4);
                const overflow = node.themes.length - visibleThemes.length;
                return (
                  <li key={node.id} className="list-row-item">
                    <button type="button" className="list-row" onClick={() => onSelectNode(node.id)}>
                      <span className="list-row-title">{node.title}</span>
                      <span className="list-row-meta">
                        {clusterTitle.length > 0 ? <span className="cluster-badge">{clusterTitle}</span> : null}
                        {visibleThemes.map((theme) => (
                          <span key={theme} className="theme-chip theme-chip-small">
                            {theme}
                          </span>
                        ))}
                        {overflow > 0 ? (
                          <span className="theme-chip theme-chip-small theme-chip-more" title={node.themes.slice(4).join(", ")}>
                            +{overflow}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="list-section">
          <div className="list-section-head">
            <h4 className="section-title">Sources ({filtered.sources.length})</h4>
            <div className="list-source-filters" role="group" aria-label="Filter sources by read status">
              {(["all", "unread", "read"] as const).map((filter) => (
                <button
                  key={filter}
                  type="button"
                  className={`filter-chip${sourceFilter === filter ? " is-active" : ""}`}
                  onClick={() => setSourceFilter(filter)}
                  aria-pressed={sourceFilter === filter}
                >
                  {filter === "all" ? "All" : filter === "unread" ? "Unread" : "Read"}
                </button>
              ))}
            </div>
          </div>
          {filtered.sources.length === 0 ? (
            <p className="drawer-empty">No matching sources.</p>
          ) : (
            <ul className="list-rows">
              {filtered.sources.map((node) => {
                const linkedCount = linkedIdeaCounts.get(node.id)?.size ?? 0;
                const source = node.source;
                const isRead = source?.read === true;
                return (
                  <li key={node.id} className="list-row-item">
                    <div className="list-source-row">
                      <button
                        type="button"
                        className="list-row list-source-main"
                        onClick={() => onSelectNode(node.id)}
                      >
                        <span className="list-source-media">
                          <SourceMedia source={source} />
                        </span>
                        <span className="list-source-text">
                          <span className="list-row-title">{node.title}</span>
                          <span className="list-source-domain">{source?.domain ?? "link"}</span>
                          <span className="list-source-linked">
                            {linkedCount} linked {linkedCount === 1 ? "idea" : "ideas"}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        className={`list-source-toggle-read${isRead ? " is-read" : ""}`}
                        onClick={() => void onToggleSourceRead(node.id, !isRead)}
                        aria-label={isRead ? `Mark ${node.title} unread` : `Mark ${node.title} read`}
                        title={isRead ? "Mark unread" : "Mark as read"}
                      >
                        {isRead ? <CircleCheck size={15} aria-hidden /> : <Circle size={15} aria-hidden />}
                      </button>
                      {source?.url ? (
                        <a
                          className="list-source-open"
                          href={source.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label="Open source in a new tab"
                        >
                          <ExternalLink size={14} aria-hidden />
                        </a>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </aside>
    </div>
  );
}
