import type { MindStore } from "../db/store";
import { computeTidyLayout, estimateNodeHeight } from "../layout";

/**
 * Re-runs the shared tidy layout over the active board and persists new coordinates for every
 * unpinned node. Pinned nodes keep their exact stored position (computeTidyLayout never returns them).
 *
 * Callers that already hold a store transaction get the writes applied inline; otherwise the batch
 * runs in its own transaction so a partial failure cannot leave half the board moved.
 */
export function autoPullUnpinned(store: MindStore): void {
  const graph = store.getGraph();
  const nodes = graph.nodes.map((node) => ({
    id: node.id,
    x: node.x,
    y: node.y,
    pinned: node.pinned,
    cluster_id: node.cluster_id,
    height: estimateNodeHeight(node),
  }));
  const positions = computeTidyLayout(nodes, graph.edges, graph.clusters);
  if (positions.length === 0) return;

  const apply = (): void => {
    for (const position of positions) {
      store.updateNode(position.id, { x: position.x, y: position.y });
    }
  };

  if (store.inTransaction()) apply();
  else store.transaction(apply);
}
