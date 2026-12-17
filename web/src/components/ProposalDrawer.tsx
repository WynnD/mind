import { X } from "lucide-react";
import { useEffect, useState } from "react";
import type { GraphState, Proposal } from "../api";

interface ProposalDrawerProps {
  open: boolean;
  proposals: Proposal[];
  graph: GraphState;
  busy: boolean;
  onClose: () => void;
  onApprove: (id: string, title?: string) => void;
  onReject: (id: string) => void;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function affectedNodeIds(proposal: Proposal): string[] {
  const payload = proposal.payload;
  switch (proposal.op) {
    case "merge_nodes":
      return stringArray(payload.source_node_ids);
    case "create_cluster":
    case "add_to_cluster":
      return stringArray(payload.node_ids);
    case "reorg_layout": {
      const positions = Array.isArray(payload.positions) ? payload.positions : [];
      return positions
        .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
        .map((entry) => entry.node_id)
        .filter((id): id is string => typeof id === "string");
    }
    default:
      return [];
  }
}

export function ProposalDrawer({
  open,
  proposals,
  graph,
  busy,
  onClose,
  onApprove,
  onReject,
}: ProposalDrawerProps) {
  const [titles, setTitles] = useState<Record<string, string>>({});

  useEffect(() => {
    setTitles((current) => {
      const next: Record<string, string> = {};
      for (const proposal of proposals) {
        const fallback = typeof proposal.payload.title === "string" ? proposal.payload.title : "";
        next[proposal.id] = current[proposal.id] ?? fallback;
      }
      return next;
    });
  }, [proposals]);

  if (!open) return null;

  const titleOf = (id: string): string => graph.nodes.find((item) => item.id === id)?.title ?? "(archived idea)";

  return (
    <div className="drawer-backdrop" onClick={onClose} role="presentation">
      <aside
        className="drawer proposal-drawer"
        role="dialog"
        aria-label="Pending proposals"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="drawer-header">
          <span className="drawer-kicker">Proposals</span>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close proposals">
            <X size={16} aria-hidden />
          </button>
        </header>

        {proposals.length === 0 ? (
          <p className="drawer-empty">The board is settled — nothing waiting for review.</p>
        ) : (
          <ul className="proposal-list">
            {proposals.map((proposal) => {
              const affected = affectedNodeIds(proposal);
              const clusterTitle =
                proposal.op === "add_to_cluster" && typeof proposal.payload.cluster_id === "string"
                  ? (graph.clusters.find((item) => item.id === proposal.payload.cluster_id)?.title ?? "(archived cluster)")
                  : null;
              return (
                <li key={proposal.id} className="proposal-card">
                  <div className="proposal-head">
                    <span className={`op-badge op-${proposal.op}`}>{proposal.op}</span>
                    <span className="proposal-reason">{proposal.reason}</span>
                  </div>

                  {proposal.op === "create_cluster" ? (
                    <label className="proposal-title-field">
                      <span className="field-label">Cluster title</span>
                      <input
                        className="field-input"
                        value={titles[proposal.id] ?? ""}
                        onChange={(event) =>
                          setTitles((current) => ({ ...current, [proposal.id]: event.target.value }))
                        }
                      />
                    </label>
                  ) : null}

                  {clusterTitle !== null ? (
                    <p className="proposal-target">
                      Target cluster: <strong>{clusterTitle}</strong>
                    </p>
                  ) : null}

                  {affected.length > 0 ? (
                    <ul className="proposal-nodes">
                      {affected.map((id) => (
                        <li key={id} className="proposal-node">
                          {titleOf(id)}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="proposal-target">No specific ideas listed.</p>
                  )}

                  <div className="proposal-actions">
                    <button
                      type="button"
                      className="primary-button"
                      onClick={() =>
                        onApprove(
                          proposal.id,
                          proposal.op === "create_cluster" ? titles[proposal.id] : undefined,
                        )
                      }
                      disabled={busy}
                    >
                      Approve
                    </button>
                    <button type="button" className="ghost-button" onClick={() => onReject(proposal.id)} disabled={busy}>
                      Reject
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </aside>
    </div>
  );
}
