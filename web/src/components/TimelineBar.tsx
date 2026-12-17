import { ChevronLeft, ChevronRight } from "lucide-react";
import type { SnapshotSummary } from "../api";

export interface TimelineCounts {
  nodes: number;
  clusters: number;
  tasks: number;
}

interface TimelineBarProps {
  snapshots: SnapshotSummary[];
  index: number;
  detailCounts: TimelineCounts | null;
  loading: boolean;
  restoring: boolean;
  onSelectIndex: (index: number) => void;
  onPrev: () => void;
  onNext: () => void;
  onRestore: (id: string) => void;
  onExit: () => void;
}

function formatSnapshotTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function TimelineBar({
  snapshots,
  index,
  detailCounts,
  loading,
  restoring,
  onSelectIndex,
  onPrev,
  onNext,
  onRestore,
  onExit,
}: TimelineBarProps) {
  const snapshot = snapshots[index];
  const maxIndex = Math.max(0, snapshots.length - 1);
  const countsText =
    loading || detailCounts === null
      ? "Loading snapshot…"
      : `${detailCounts.nodes} nodes · ${detailCounts.clusters} clusters · ${detailCounts.tasks} tasks`;

  return (
    <div className="timeline-bar" role="region" aria-label="Snapshot timeline">
      <div className="timeline-controls">
        <button
          type="button"
          className="timeline-step"
          onClick={onPrev}
          disabled={index <= 0 || loading}
          aria-label="Previous snapshot"
          title="Previous snapshot"
        >
          <ChevronLeft size={15} aria-hidden />
        </button>
        <input
          className="timeline-slider"
          type="range"
          min={0}
          max={maxIndex}
          step={1}
          value={index}
          onChange={(event) => onSelectIndex(Number(event.target.value))}
          aria-label="Snapshot timeline"
          disabled={snapshots.length < 2 || loading}
        />
        <button
          type="button"
          className="timeline-step"
          onClick={onNext}
          disabled={index >= maxIndex || loading}
          aria-label="Next snapshot"
          title="Next snapshot"
        >
          <ChevronRight size={15} aria-hidden />
        </button>
      </div>

      {snapshot ? (
        <div className="timeline-info">
          <span className="timeline-timestamp">{formatSnapshotTimestamp(snapshot.created_at)}</span>
          <span className={`timeline-actor actor-${snapshot.actor}`}>{snapshot.actor}</span>
          <span className="timeline-summary">{snapshot.summary}</span>
          <span className="timeline-counts">{countsText}</span>
        </div>
      ) : (
        <div className="timeline-info">
          <span className="timeline-summary">No snapshots available.</span>
        </div>
      )}

      <div className="timeline-actions">
        <button
          type="button"
          className="primary-button timeline-restore"
          onClick={() => snapshot && onRestore(snapshot.id)}
          disabled={!snapshot || loading || restoring}
        >
          Restore this snapshot
        </button>
        <button type="button" className="ghost-button timeline-exit" onClick={onExit}>
          Exit
        </button>
      </div>
    </div>
  );
}
