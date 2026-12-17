import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { SlidersHorizontal } from "lucide-react";
import type { ZoomStage } from "../layout";

export interface ClusterFrameData extends Record<string, unknown> {
  title: string;
  summary: string;
  width: number;
  height: number;
  nodeCount: number;
  ideaCount: number;
  sourceCount: number;
  researchCount: number;
  topThemes: string[];
  previewTitles: string[];
  accentColor: string;
  zoomStage: ZoomStage;
  dimmed: boolean;
  matchingCount: number | null;
  onZoomIn?: () => void;
  onInspect?: () => void;
}

export type ClusterFrameType = Node<ClusterFrameData, "clusterFrame">;

function pluralized(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function ClusterFrameNode({ data, selected }: NodeProps<ClusterFrameType>) {
  const isOverview = data.zoomStage === "overview";
  const className = isOverview
    ? `cluster-frame is-overview${selected ? " is-selected" : ""}${data.dimmed ? " is-dimmed" : ""}`
    : `cluster-frame${selected ? " is-selected" : ""}${data.dimmed ? " is-dimmed" : ""}`;

  const handles = (
    <>
      <Handle type="source" position={Position.Top} id="top" className="cluster-handle" />
      <Handle type="source" position={Position.Right} id="right" className="cluster-handle" />
      <Handle type="source" position={Position.Bottom} id="bottom" className="cluster-handle" />
      <Handle type="source" position={Position.Left} id="left" className="cluster-handle" />
    </>
  );

  if (!isOverview) {
    return (
      <section
        className={className}
        style={{ width: data.width, height: data.height }}
        aria-label={`Cluster ${data.title}`}
      >
        {handles}
        <div className="cluster-header">
          <span className="cluster-pill" title={data.summary.length > 0 ? data.summary : undefined}>
            {data.title}
            <span className="cluster-count">{data.nodeCount}</span>
          </span>
        </div>
      </section>
    );
  }

  const stats: string[] = [];
  if (data.ideaCount > 0) stats.push(pluralized(data.ideaCount, "idea", "ideas"));
  if (data.sourceCount > 0) stats.push(pluralized(data.sourceCount, "source", "sources"));
  if (data.researchCount > 0) stats.push(pluralized(data.researchCount, "brief", "briefs"));
  if (stats.length === 0) stats.push(pluralized(data.nodeCount, "card", "cards"));

  const summaryText =
    data.summary.trim().length > 0
      ? data.summary
      : `${pluralized(data.nodeCount, "card", "cards")} grouped together — zoom in to explore.`;

  return (
    <section
      className={className}
      style={{ width: data.width, height: data.height }}
      aria-label={`Cluster ${data.title}`}
      onClick={(event) => {
        event.stopPropagation();
        data.onZoomIn?.();
      }}
    >
      {handles}
      <div className="territory-accent" style={{ background: data.accentColor }} />
      <div className="territory-content">
        <div className="territory-top">
          <header className="territory-header">
            <h2 className="territory-title">{data.title}</h2>
            <button
              type="button"
              className="territory-inspect"
              aria-label="Inspect cluster"
              title="Inspect cluster"
              onClick={(event) => {
                event.stopPropagation();
                data.onInspect?.();
              }}
            >
              <SlidersHorizontal size={28} aria-hidden />
            </button>
          </header>
          <p className="territory-summary">{summaryText}</p>
        </div>
        {data.previewTitles.length > 0 ? (
          <div className="territory-previews">
            <ul className="territory-preview-list">
              {data.previewTitles.slice(0, 3).map((title, index) => (
                <li key={`${title}-${index}`} className="territory-preview-item">
                  <span
                    className="territory-preview-dot"
                    style={{ background: data.accentColor }}
                    aria-hidden
                  />
                  <span className="territory-preview-text">{title}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="territory-bottom">
          <div className="territory-stats">
            <span className="territory-stat-text">{stats.join(" · ")}</span>
            {data.matchingCount !== null ? (
              <span className="territory-matching">{data.matchingCount} matching</span>
            ) : null}
          </div>
          <div className="territory-footer">Open →</div>
        </div>
      </div>
    </section>
  );
}
