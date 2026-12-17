import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { BookOpen, CheckSquare, Link2, Loader2, Pin } from "lucide-react";
import type { ZoomStage } from "../layout";

export interface IdeaNodeData extends Record<string, unknown> {
  title: string;
  body: string;
  clusterColor: string;
  pinned: boolean;
  highlighted: boolean;
  themes: string[];
  activeTheme?: string | null;
  onSelectTheme?: (theme: string) => void;
  dimmed: boolean;
  sourceLinkCount: number;
  taskCounts: { todo: number; done: number; total: number };
  hasResearch: boolean;
  researching: boolean;
  zoomStage: ZoomStage;
  insightStep?: number | null;
  pickingOrder?: number | null;
}

export type IdeaNodeType = Node<IdeaNodeData, "idea">;

export function IdeaNode({ data, selected }: NodeProps<IdeaNodeType>) {
  const visibleThemes = data.themes.slice(0, 3);
  const overflow = data.themes.length - visibleThemes.length;
  const isDetail = data.zoomStage === "detail";
  const isScan = data.zoomStage === "scan";
  const isOverview = data.zoomStage === "overview";

  return (
    <article
      className={`idea-node${selected ? " is-selected" : ""}${data.highlighted ? " is-highlighted" : ""}${
        data.dimmed ? " is-dimmed" : ""
      }${isScan ? " is-zoom-scan" : ""}${isOverview ? " is-zoom-overview" : ""}${
        data.insightStep != null ? " is-insight-active" : ""
      }${data.pickingOrder != null ? " is-insight-picked" : ""}`}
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

      <div className="idea-accent" style={{ background: data.clusterColor }} />
      <div className="idea-content">
        <header className="idea-header">
          <h3 className="idea-title">{data.title}</h3>
          <span className="idea-header-marks">
            {data.researching ? (
              <span className="idea-research-badge is-researching" title="Researching sources…">
                <Loader2 size={12} className="spin" aria-hidden />
              </span>
            ) : data.hasResearch ? (
              <span className="idea-research-badge" title="Research brief attached">
                <BookOpen size={12} aria-hidden />
              </span>
            ) : null}
            {data.sourceLinkCount > 0 ? (
              <span
                className="idea-source-badge"
                title={`${data.sourceLinkCount} linked ${data.sourceLinkCount === 1 ? "source" : "sources"}`}
              >
                <Link2 size={12} aria-hidden />
                <span>{data.sourceLinkCount}</span>
              </span>
            ) : null}
            {data.pinned ? (
              <span className="pin-mark" title="Pinned in place">
                <Pin size={13} aria-hidden />
              </span>
            ) : null}
          </span>
        </header>
        {isDetail ? <p className="idea-body">{data.body}</p> : null}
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
