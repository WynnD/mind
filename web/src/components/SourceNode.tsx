import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { CheckSquare, ExternalLink, FileAudio, FileText, FileVideo, Globe, Pin } from "lucide-react";
import { useEffect, useState } from "react";
import type { SourceMeta } from "../api";
import type { ZoomStage } from "../layout";
import { formatBytes, mediaKindLabel } from "../media";

export interface SourceNodeData extends Record<string, unknown> {
  title: string;
  body: string;
  clusterColor: string;
  pinned: boolean;
  highlighted: boolean;
  themes: string[];
  activeTheme?: string | null;
  onSelectTheme?: (theme: string) => void;
  dimmed: boolean;
  source: SourceMeta | null;
  taskCounts: { todo: number; done: number; total: number };
  zoomStage: ZoomStage;
  insightStep?: number | null;
  pickingOrder?: number | null;
}

export type SourceNodeType = Node<SourceNodeData, "source">;

export function SourceNode({ data, selected }: NodeProps<SourceNodeType>) {
  const visibleThemes = data.themes.slice(0, 3);
  const overflow = data.themes.length - visibleThemes.length;
  const source = data.source;
  const [imageFailed, setImageFailed] = useState(false);
  const [faviconFailed, setFaviconFailed] = useState(false);
  const imageSrc = source?.image_url ?? (source?.media_kind === "image" ? source?.url ?? null : null);
  const localMediaKind =
    source?.media_kind === "pdf" ||
    source?.media_kind === "audio" ||
    source?.media_kind === "video" ||
    source?.media_kind === "text"
      ? source.media_kind
      : null;
  const isDetail = data.zoomStage === "detail";
  const isScan = data.zoomStage === "scan";
  const isOverview = data.zoomStage === "overview";

  useEffect(() => {
    setImageFailed(false);
    setFaviconFailed(false);
  }, [source?.image_url, source?.url, source?.media_kind, source?.favicon_url]);

  const showImage = Boolean(imageSrc) && !imageFailed;
  const showFavicon = Boolean(source?.favicon_url) && !faviconFailed;

  return (
    <article
      className={`idea-node source-node${selected ? " is-selected" : ""}${
        data.highlighted ? " is-highlighted" : ""
      }${data.dimmed ? " is-dimmed" : ""}${isScan ? " is-zoom-scan" : ""}${
        isOverview ? " is-zoom-overview" : ""
      }${data.insightStep != null ? " is-insight-active" : ""}${
        data.pickingOrder != null ? " is-insight-picked" : ""
      }`}
      aria-label={data.title}
    >
      {data.insightStep != null ? (
        <span className="insight-step-badge" title={`Insight step ${data.insightStep}`}>
          {data.insightStep}
        </span>
      ) : data.pickingOrder != null ? (
        <span className="insight-step-badge is-picking" title={`Selected thought #${data.pickingOrder}`}>
          {data.pickingOrder}
        </span>
      ) : null}

      <Handle type="source" position={Position.Top} id="top" className="node-handle" />
      <Handle type="source" position={Position.Right} id="right" className="node-handle" />
      <Handle type="source" position={Position.Bottom} id="bottom" className="node-handle" />
      <Handle type="source" position={Position.Left} id="left" className="node-handle" />

      <div className="idea-accent source-accent" />
      <div className="idea-content">
        {isDetail && showImage && imageSrc ? (
          <div className="source-image-wrap">
            <img
              className="source-thumb"
              src={imageSrc}
              alt=""
              loading="lazy"
              onError={() => setImageFailed(true)}
            />
          </div>
        ) : null}

        <div className="source-meta-row">
          {showFavicon && source?.favicon_url ? (
            <img
              className="source-favicon"
              src={source.favicon_url}
              alt=""
              loading="lazy"
              onError={() => setFaviconFailed(true)}
            />
          ) : (
            <span className="source-favicon-fallback" aria-hidden>
              <Globe size={12} />
            </span>
          )}
          <span className="source-kicker">SOURCE</span>
          <span className="source-domain">{source?.domain ?? "link"}</span>
          {source ? (
            source.read === true ? (
              <span className="source-read-pill" title="Marked as read">
                READ
              </span>
            ) : (
              <span className="source-unread-dot" title="Unread" aria-label="Unread" />
            )
          ) : null}
          {source?.url ? (
            <a
              className="source-open-link"
              href={source.url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open source in a new tab"
            >
              <ExternalLink size={13} aria-hidden />
            </a>
          ) : null}
        </div>

        {isDetail && localMediaKind && source ? (
          <div className="source-media-row source-file-badge">
            <span className={`source-media-badge media-kind-${localMediaKind}`}>
              {localMediaKind === "audio" ? (
                <FileAudio size={12} aria-hidden />
              ) : localMediaKind === "video" ? (
                <FileVideo size={12} aria-hidden />
              ) : (
                <FileText size={12} aria-hidden />
              )}
              <span>{mediaKindLabel(localMediaKind)}</span>
            </span>
            <span className="source-media-filename">{source.file_name ?? source.site_name ?? data.title}</span>
            {typeof source.size_bytes === "number" ? (
              <span className="source-media-size">{formatBytes(source.size_bytes)}</span>
            ) : null}
          </div>
        ) : null}

        {isDetail && source?.media_kind === "audio" && source.url ? (
          <audio className="media-audio-inline" controls preload="none" src={source.url} />
        ) : null}

        <header className="idea-header">
          <h3 className="idea-title">{data.title}</h3>
          {data.pinned ? (
            <span className="pin-mark" title="Pinned in place">
              <Pin size={13} aria-hidden />
            </span>
          ) : null}
        </header>
        {isDetail ? <p className="idea-body source-body">{data.body}</p> : null}
        {isDetail && data.themes.length > 0 ? (
          <div className="idea-themes">
            {visibleThemes.map((theme) => (
              <button
                key={theme}
                type="button"
                className={`theme-chip theme-chip-small${data.activeTheme === theme ? " is-active" : ""}`}
                onClick={(event) => {
                  event.stopPropagation();
                  data.onSelectTheme?.(theme);
                }}
                aria-pressed={data.activeTheme === theme}
              >
                {theme}
              </button>
            ))}
            {overflow > 0 ? (
              <span className="theme-chip theme-chip-small theme-chip-more" title={data.themes.slice(3).join(", ")}>
                +{overflow}
              </span>
            ) : null}
          </div>
        ) : null}
        {!isOverview && data.taskCounts.total > 0 ? (
          <div className="idea-footer">
            <span
              className="node-task-pill"
              title={`${data.taskCounts.todo} todo, ${data.taskCounts.done} done`}
            >
              <CheckSquare size={11} aria-hidden />
              <span>
                {data.taskCounts.todo > 0 ? `${data.taskCounts.todo} todo` : `✓ ${data.taskCounts.done}/${data.taskCounts.total}`}
              </span>
            </span>
          </div>
        ) : null}
      </div>
    </article>
  );
}
