export const NODE_WIDTH = 264;
export const NODE_HEIGHT = 216;
/** Realistic height for Source cards that carry a preview image. */
export const SOURCE_IMAGE_HEIGHT = 336;
export const CLUSTER_PAD_X = 56;
export const CLUSTER_PAD_TOP = 76;
export const CLUSTER_PAD_BOTTOM = 56;
export const NODE_GAP_X = 56;
export const NODE_GAP_Y = 56;
export const ISLAND_GAP = 110;
export const OVERVIEW_CARD_WIDTH = 920;
export const OVERVIEW_CARD_HEIGHT = 620;
export const OVERVIEW_OUTLIER_WIDTH = 520;
export const OVERVIEW_OUTLIER_HEIGHT = 240;
export const OVERVIEW_GAP = 200;

export interface LayoutNode {
  id: string;
  x: number;
  y: number;
  pinned: boolean;
  cluster_id: string | null;
  /** Optional per-node estimated height (default NODE_HEIGHT; SOURCE_IMAGE_HEIGHT for image sources). */
  height?: number;
}

export interface LayoutEdge {
  from_node_id: string;
  to_node_id: string;
}

export interface LayoutCluster {
  id: string;
}

export interface LayoutResult {
  id: string;
  x: number;
  y: number;
}

export type HandleSide = "top" | "right" | "bottom" | "left";

export type ZoomStage = "overview" | "scan" | "detail";

export function zoomStageFor(zoom: number): ZoomStage {
  if (zoom < 0.5) return "overview";
  if (zoom < 0.85) return "scan";
  return "detail";
}

export interface OverviewBridgeEdge {
  id: string;
  source: string; // frame:<clusterId> or unclustered nodeId
  target: string;
  count: number;
  maxStrength: 1 | 2 | 3;
  topRelation: string;
}

export interface OverviewBoxInput {
  id: string;
  centerX: number;
  centerY: number;
  width: number;
  height: number;
}

export interface OverviewBoxRect {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
}

export interface HandleAssignmentInput {
  id: string;
  from_node_id: string;
  to_node_id: string;
}

export interface NodeCenter {
  x: number;
  y: number;
}

export function chooseEdgeHandles(
  from: { x: number; y: number; width?: number; height?: number },
  to: { x: number; y: number; width?: number; height?: number },
): { sourceHandle: HandleSide; targetHandle: HandleSide } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0
      ? { sourceHandle: "right", targetHandle: "left" }
      : { sourceHandle: "left", targetHandle: "right" };
  }
  return dy >= 0
    ? { sourceHandle: "bottom", targetHandle: "top" }
    : { sourceHandle: "top", targetHandle: "bottom" };
}

export function assignEdgeHandles(
  edges: HandleAssignmentInput[],
  centers: ReadonlyMap<string, NodeCenter>,
): Map<string, { sourceHandle: HandleSide; targetHandle: HandleSide }> {
  const assignments = new Map<string, { sourceHandle: HandleSide; targetHandle: HandleSide }>();
  const counts = new Map<string, Record<HandleSide, number>>();

  const loadsFor = (nodeId: string): Record<HandleSide, number> => {
    let loads = counts.get(nodeId);
    if (!loads) {
      loads = { top: 0, right: 0, bottom: 0, left: 0 };
      counts.set(nodeId, loads);
    }
    return loads;
  };
  const load = (nodeId: string, side: HandleSide): number => counts.get(nodeId)?.[side] ?? 0;
  const assign = (
    edgeId: string,
    fromId: string,
    toId: string,
    sourceHandle: HandleSide,
    targetHandle: HandleSide,
  ): void => {
    assignments.set(edgeId, { sourceHandle, targetHandle });
    loadsFor(fromId)[sourceHandle] += 1;
    loadsFor(toId)[targetHandle] += 1;
  };

  const diagonalEdges: Array<{
    edge: HandleAssignmentInput;
    dx: number;
    dy: number;
    absX: number;
    absY: number;
  }> = [];

  // Pass 1: unambiguous edges claim their exact facing handles first.
  for (const edge of edges) {
    const from = centers.get(edge.from_node_id);
    const to = centers.get(edge.to_node_id);
    if (!from || !to) continue;

    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);

    if (absX > 1.8 * absY || absY === 0) {
      assign(
        edge.id,
        edge.from_node_id,
        edge.to_node_id,
        dx >= 0 ? "right" : "left",
        dx >= 0 ? "left" : "right",
      );
      continue;
    }

    if (absY > 1.8 * absX || absX === 0) {
      assign(
        edge.id,
        edge.from_node_id,
        edge.to_node_id,
        dy >= 0 ? "bottom" : "top",
        dy >= 0 ? "top" : "bottom",
      );
      continue;
    }

    diagonalEdges.push({ edge, dx, dy, absX, absY });
  }

  // Pass 2: spread diagonal edges across the least-loaded facing handles.
  for (const { edge, dx, dy, absX, absY } of diagonalEdges) {
    const hSrc: HandleSide = dx >= 0 ? "right" : "left";
    const vSrc: HandleSide = dy >= 0 ? "bottom" : "top";
    const hTgt: HandleSide = dx >= 0 ? "left" : "right";
    const vTgt: HandleSide = dy >= 0 ? "top" : "bottom";
    const dominantHorizontal = absX >= absY;

    const candidatePairs: Array<[HandleSide, HandleSide]> = [
      [hSrc, hTgt],
      [vSrc, vTgt],
      [hSrc, vTgt],
      [vSrc, hTgt],
    ];

    let bestSource: HandleSide = hSrc;
    let bestTarget: HandleSide = hTgt;
    let bestScore = Number.POSITIVE_INFINITY;
    let bestMatchesDominant = false;

    for (const [sourceHandle, targetHandle] of candidatePairs) {
      const score =
        load(edge.from_node_id, sourceHandle) + load(edge.to_node_id, targetHandle);
      const matchesDominant = dominantHorizontal
        ? sourceHandle === hSrc && targetHandle === hTgt
        : sourceHandle === vSrc && targetHandle === vTgt;
      const better =
        score < bestScore ||
        (score === bestScore && matchesDominant && !bestMatchesDominant);
      if (better) {
        bestSource = sourceHandle;
        bestTarget = targetHandle;
        bestScore = score;
        bestMatchesDominant = matchesDominant;
      }
    }

    assign(edge.id, edge.from_node_id, edge.to_node_id, bestSource, bestTarget);
  }

  return assignments;
}

interface OverviewBridgeGroup {
  source: string;
  target: string;
  count: number;
  maxStrength: 1 | 2 | 3;
  topRelation: string;
}

export function buildOverviewBridges(
  nodes: Array<{ id: string; cluster_id: string | null }>,
  edges: Array<{
    id: string;
    from_node_id: string;
    to_node_id: string;
    relation: string;
    strength?: number;
  }>,
  activeClusterIds: ReadonlySet<string>,
  framePrefix: string,
): OverviewBridgeEdge[] {
  const entityByNode = new Map<string, string>();
  for (const node of nodes) {
    const entityId =
      node.cluster_id !== null && activeClusterIds.has(node.cluster_id)
        ? framePrefix + node.cluster_id
        : node.id;
    entityByNode.set(node.id, entityId);
  }

  const groups = new Map<string, OverviewBridgeGroup>();
  for (const edge of edges) {
    const fromEntity = entityByNode.get(edge.from_node_id);
    const toEntity = entityByNode.get(edge.to_node_id);
    if (fromEntity === undefined || toEntity === undefined || fromEntity === toEntity) continue;

    const [source, target] =
      compareIds(fromEntity, toEntity) < 0 ? [fromEntity, toEntity] : [toEntity, fromEntity];
    const pairKey = `${source}\u0000${target}`;
    const clampedStrength = Math.max(1, Math.min(3, Math.round(edge.strength ?? 2))) as 1 | 2 | 3;

    const existing = groups.get(pairKey);
    if (!existing) {
      groups.set(pairKey, {
        source,
        target,
        count: 1,
        maxStrength: clampedStrength,
        topRelation: edge.relation,
      });
      continue;
    }

    existing.count += 1;
    if (
      clampedStrength > existing.maxStrength ||
      (clampedStrength === existing.maxStrength && compareIds(edge.relation, existing.topRelation) < 0)
    ) {
      existing.maxStrength = clampedStrength;
      existing.topRelation = edge.relation;
    }
  }

  return [...groups.values()]
    .sort((first, second) => {
      const bySource = compareIds(first.source, second.source);
      return bySource !== 0 ? bySource : compareIds(first.target, second.target);
    })
    .map((group) => ({
      id: `bridge:${group.source}->${group.target}`,
      source: group.source,
      target: group.target,
      count: group.count,
      maxStrength: group.maxStrength,
      topRelation: group.topRelation,
    }));
}

/**
 * Deterministic non-overlapping overview placement: packs boxes into a centered landscape grid
 * while preserving their approximate top-to-bottom, left-to-right spatial ordering.
 */
export function computeOverviewLayout(boxes: OverviewBoxInput[]): Map<string, OverviewBoxRect> {
  const result = new Map<string, OverviewBoxRect>();
  if (boxes.length === 0) return result;

  const cols = Math.min(boxes.length, Math.max(1, Math.ceil(Math.sqrt(boxes.length * 1.45))));
  const rowCount = Math.ceil(boxes.length / cols);

  const orderedByPosition = [...boxes].sort((first, second) => {
    if (first.centerY !== second.centerY) return first.centerY - second.centerY;
    if (first.centerX !== second.centerX) return first.centerX - second.centerX;
    return compareIds(first.id, second.id);
  });

  const rows: OverviewBoxInput[][] = [];
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    const start = rowIndex * cols;
    const row = orderedByPosition.slice(start, start + cols);
    row.sort((first, second) => {
      if (first.centerX !== second.centerX) return first.centerX - second.centerX;
      return compareIds(first.id, second.id);
    });
    rows.push(row);
  }

  const rowMetrics = rows.map((row) => ({
    width: row.reduce((sum, box) => sum + box.width, 0) + (row.length - 1) * OVERVIEW_GAP,
    height: Math.max(...row.map((box) => box.height)),
  }));
  const totalHeight =
    rowMetrics.reduce((sum, metrics) => sum + metrics.height, 0) + (rows.length - 1) * OVERVIEW_GAP;

  const originX =
    (Math.min(...boxes.map((box) => box.centerX)) + Math.max(...boxes.map((box) => box.centerX))) / 2;
  const originY =
    (Math.min(...boxes.map((box) => box.centerY)) + Math.max(...boxes.map((box) => box.centerY))) / 2;

  let rowTop = originY - totalHeight / 2;
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    const metrics = rowMetrics[rowIndex];
    if (!row || !metrics) continue;

    const rowCenterY = round2(rowTop + metrics.height / 2);
    let cursorX = originX - metrics.width / 2;
    for (const box of row) {
      const width = round2(box.width);
      const height = round2(box.height);
      const centerX = round2(cursorX + box.width / 2);
      const centerY = rowCenterY;
      const rect: OverviewBoxRect = {
        id: box.id,
        x: round2(centerX - width / 2),
        y: round2(centerY - height / 2),
        width,
        height,
        centerX,
        centerY,
      };
      result.set(rect.id, rect);
      cursorX += box.width + OVERVIEW_GAP;
    }
    rowTop += metrics.height + OVERVIEW_GAP;
  }

  return result;
}

export function estimateNodeHeight(node: {
  kind?: string;
  source?: { image_url?: string | null } | null;
}): number {
  return node.kind === "source" && node.source?.image_url ? SOURCE_IMAGE_HEIGHT : NODE_HEIGHT;
}

interface SizedNode {
  id: string;
  x: number;
  y: number;
  height: number;
  pinned: boolean;
  cluster_id: string | null;
}

interface PlacementBox {
  id: string;
  centerX: number;
  centerY: number;
  /** Island box width plus the gap margin used when it was placed. */
  inflatedWidth: number;
  /** Island box height plus the gap margin used when it was placed. */
  inflatedHeight: number;
  memberCount: number;
}

interface UnpinnedIsland {
  id: string;
  memberCount: number;
  boxWidth: number;
  boxHeight: number;
  /** Member coordinates relative to the island's padded bounding box center. */
  localPositions: Map<string, { x: number; y: number }>;
}

const STEP_D_VERIFY_GAP = 32;
const SPIRAL_STEP = 8;
/** Keeps rounded card gaps comfortably above the exact constants after floating-point subtraction. */
const GAP_CUSHION = 0.1;

const SPIRAL_DIRECTIONS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [Math.SQRT1_2, Math.SQRT1_2],
  [0, 1],
  [-Math.SQRT1_2, Math.SQRT1_2],
  [-1, 0],
  [-Math.SQRT1_2, -Math.SQRT1_2],
  [0, -1],
  [Math.SQRT1_2, -Math.SQRT1_2],
];

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function compareIds(first: string, second: string): number {
  return first < second ? -1 : first > second ? 1 : 0;
}

/**
 * Hard AABB separation for two cards of identical width. Returns true when either the horizontal
 * edge gap is at least gapX or the vertical edge gap is at least gapY.
 */
function boxesSeparated(
  first: { x: number; y: number; height: number },
  second: { x: number; y: number; height: number },
  gapX: number,
  gapY: number,
): boolean {
  const dx = Math.abs(first.x - second.x);
  if (dx >= NODE_WIDTH + gapX) return true;
  const dy = Math.abs(first.y - second.y);
  return dy >= (first.height + second.height) / 2 + gapY;
}

/** Deterministic greedy BFS/degree ordering so internally linked members sit next to each other. */
function orderClusterMembers(memberIds: string[], edges: LayoutEdge[]): string[] {
  const memberSet = new Set(memberIds);
  const adjacency = new Map<string, Set<string>>();
  for (const id of memberIds) adjacency.set(id, new Set<string>());

  for (const edge of edges) {
    const from = edge.from_node_id;
    const to = edge.to_node_id;
    if (from === to || !memberSet.has(from) || !memberSet.has(to)) continue;
    adjacency.get(from)?.add(to);
    adjacency.get(to)?.add(from);
  }

  const remaining = new Set(memberIds);
  const ordered: string[] = [];

  while (remaining.size > 0) {
    let bestId: string | null = null;
    let bestNeighborScore = -1;
    let bestDegree = -1;

    for (const id of remaining) {
      const neighbors = adjacency.get(id);
      let neighborScore = 0;
      if (neighbors) {
        for (const neighbor of neighbors) {
          if (!remaining.has(neighbor)) neighborScore += 1;
        }
      }
      const degree = neighbors ? neighbors.size : 0;

      const better =
        bestId === null ||
        neighborScore > bestNeighborScore ||
        (neighborScore === bestNeighborScore &&
          (degree > bestDegree || (degree === bestDegree && compareIds(id, bestId) < 0)));

      if (better) {
        bestId = id;
        bestNeighborScore = neighborScore;
        bestDegree = degree;
      }
    }

    if (bestId === null) break;
    ordered.push(bestId);
    remaining.delete(bestId);
  }

  return ordered;
}

/** Yields lattice offsets ring by ring, nearest to the anchor first, deterministically. */
function* slotOffsets(stepX: number, stepY: number): Generator<{ dx: number; dy: number }> {
  for (let ring = 0; ; ring += 1) {
    const points: Array<{ i: number; j: number; distanceSq: number }> = [];
    for (let i = -ring; i <= ring; i += 1) {
      for (let j = -ring; j <= ring; j += 1) {
        if (Math.max(Math.abs(i), Math.abs(j)) !== ring) continue;
        const dx = i * stepX;
        const dy = j * stepY;
        points.push({ i, j, distanceSq: dx * dx + dy * dy });
      }
    }
    points.sort((first, second) => {
      if (first.distanceSq !== second.distanceSq) return first.distanceSq - second.distanceSq;
      const manhattanFirst = Math.abs(first.i) + Math.abs(first.j);
      const manhattanSecond = Math.abs(second.i) + Math.abs(second.j);
      if (manhattanFirst !== manhattanSecond) return manhattanFirst - manhattanSecond;
      if (first.i !== second.i) return first.i - second.i;
      return first.j - second.j;
    });
    for (const point of points) {
      yield { dx: point.i * stepX, dy: point.j * stepY };
    }
  }
}

/**
 * Finds the nearest candidate island center around the anchor whose inflated bounding box has
 * zero AABB overlap with every already-placed island box. Guaranteed to terminate because the
 * positive-x ray eventually clears every finite placed box.
 */
function findFreeIslandCenter(
  anchorX: number,
  anchorY: number,
  inflatedWidth: number,
  inflatedHeight: number,
  placedBoxes: PlacementBox[],
): { x: number; y: number } {
  for (let radius = 0; ; radius += SPIRAL_STEP) {
    for (const [directionX, directionY] of SPIRAL_DIRECTIONS) {
      const candidateX = round2(anchorX + radius * directionX);
      const candidateY = round2(anchorY + radius * directionY);
      const overlaps = placedBoxes.some((box) => {
        const dx = Math.abs(candidateX - box.centerX);
        const dy = Math.abs(candidateY - box.centerY);
        const requiredX = (inflatedWidth + box.inflatedWidth) / 2;
        const requiredY = (inflatedHeight + box.inflatedHeight) / 2;
        return dx < requiredX && dy < requiredY;
      });
      if (!overlaps) return { x: candidateX, y: candidateY };
    }
  }
}

interface NodeBox {
  id: string;
  x: number;
  y: number;
  height: number;
  pinned: boolean;
}

function findFreeNodePosition(node: NodeBox, allBoxes: NodeBox[]): { x: number; y: number } {
  for (let radius = 0; ; radius += SPIRAL_STEP) {
    for (const [directionX, directionY] of SPIRAL_DIRECTIONS) {
      const candidateX = round2(node.x + radius * directionX);
      const candidateY = round2(node.y + radius * directionY);
      const candidate = { x: candidateX, y: candidateY, height: node.height };
      const clean = allBoxes.every(
        (other) =>
          other === node ||
          boxesSeparated(
            candidate,
            other,
            STEP_D_VERIFY_GAP + GAP_CUSHION,
            STEP_D_VERIFY_GAP + GAP_CUSHION,
          ),
      );
      if (clean) return { x: candidateX, y: candidateY };
    }
  }
}

function paddedClusterBox(members: SizedNode[]): {
  width: number;
  height: number;
  centerX: number;
  centerY: number;
} {
  let minLeft = Number.POSITIVE_INFINITY;
  let maxRight = Number.NEGATIVE_INFINITY;
  let minTop = Number.POSITIVE_INFINITY;
  let maxBottom = Number.NEGATIVE_INFINITY;

  for (const member of members) {
    minLeft = Math.min(minLeft, member.x - NODE_WIDTH / 2);
    maxRight = Math.max(maxRight, member.x + NODE_WIDTH / 2);
    minTop = Math.min(minTop, member.y - member.height / 2);
    maxBottom = Math.max(maxBottom, member.y + member.height / 2);
  }

  const left = minLeft - CLUSTER_PAD_X;
  const right = maxRight + CLUSTER_PAD_X;
  const top = minTop - CLUSTER_PAD_TOP;
  const bottom = maxBottom + CLUSTER_PAD_BOTTOM;

  return {
    width: right - left,
    height: bottom - top,
    centerX: (left + right) / 2,
    centerY: (top + bottom) / 2,
  };
}

/**
 * Pure tidy layout: deterministic zero-overlap island packing.
 *
 * - Every active cluster with members becomes a Cluster Island, and every unclustered node becomes
 *   a Single-Node Island.
 * - Pinned members stay locked at their exact coordinates and are never returned; their cluster (or
 *   loose single-node island) is treated as a fixed obstacle for the rest of the board.
 * - Unpinned cluster islands use a balanced grid sized to the tallest card in each row, and all
 *   unpinned islands are packed with hard AABB island-gap checks.
 */
export function computeTidyLayout(
  nodes: LayoutNode[],
  edges: LayoutEdge[],
  clusters: LayoutCluster[],
): LayoutResult[] {
  if (nodes.length === 0) return [];

  const clusterOrder = [...new Set(clusters.map((cluster) => cluster.id))];
  const clusterMemberLists = new Map<string, SizedNode[]>();
  for (const clusterId of clusterOrder) clusterMemberLists.set(clusterId, []);

  const unclusteredNodes: SizedNode[] = [];
  const sizedNodesById = new Map<string, SizedNode>();

  for (const node of nodes) {
    const sized: SizedNode = {
      id: node.id,
      x: node.x,
      y: node.y,
      height: node.height ?? NODE_HEIGHT,
      pinned: node.pinned,
      cluster_id: node.cluster_id,
    };
    sizedNodesById.set(node.id, sized);
    if (node.cluster_id !== null && clusterMemberLists.has(node.cluster_id)) {
      clusterMemberLists.get(node.cluster_id)?.push(sized);
    } else {
      unclusteredNodes.push(sized);
    }
  }

  const islandForNode = new Map<string, string>();
  const fixedBoxes: PlacementBox[] = [];
  const unpinnedIslands: UnpinnedIsland[] = [];
  const worldPositions = new Map<string, { x: number; y: number }>();
  // Every pinned node in the graph is fixed in world space, so pinned-cluster slots avoid all of
  // them (and every unpinned slot already assigned to a pinned-anchored island) globally.
  const fixedObstacleMembers: SizedNode[] = [...sizedNodesById.values()].filter(
    (node) => node.pinned,
  );

  // Step A + B: build islands and arrange members.
  for (const clusterId of clusterOrder) {
    const members = clusterMemberLists.get(clusterId) ?? [];
    if (members.length === 0) continue;

    const islandId = `cluster:${clusterId}`;
    for (const member of members) islandForNode.set(member.id, islandId);

    const pinnedMembers = members.filter((member) => member.pinned);
    const unpinnedMembers = members.filter((member) => !member.pinned);

    if (pinnedMembers.length > 0) {
      const anchorX = pinnedMembers.reduce((sum, member) => sum + member.x, 0) / pinnedMembers.length;
      const anchorY = pinnedMembers.reduce((sum, member) => sum + member.y, 0) / pinnedMembers.length;
      const maxMemberHeight = Math.max(...members.map((member) => member.height));
      // Step by +1px over the required gap so round2() and IEEE-754 subtraction never reject Ring 1 slots.
      const stepX = NODE_WIDTH + NODE_GAP_X + 1;
      const stepY = maxMemberHeight + NODE_GAP_Y + 1;

      const orderedUnpinnedIds = orderClusterMembers(
        unpinnedMembers.map((member) => member.id),
        edges,
      );

      for (const memberId of orderedUnpinnedIds) {
        const member = sizedNodesById.get(memberId);
        if (!member) continue;
        for (const offset of slotOffsets(stepX, stepY)) {
          const candidate = {
            x: round2(anchorX + offset.dx),
            y: round2(anchorY + offset.dy),
            height: member.height,
          };
          const clean = fixedObstacleMembers.every((other) =>
            boxesSeparated(
              candidate,
              other,
              NODE_GAP_X,
              NODE_GAP_Y,
            ),
          );
          if (!clean) continue;
          member.x = candidate.x;
          member.y = candidate.y;
          fixedObstacleMembers.push(member);
          worldPositions.set(member.id, { x: member.x, y: member.y });
          break;
        }
      }

      const box = paddedClusterBox(members);
      fixedBoxes.push({
        id: islandId,
        centerX: box.centerX,
        centerY: box.centerY,
        inflatedWidth: box.width + ISLAND_GAP,
        inflatedHeight: box.height + ISLAND_GAP,
        memberCount: members.length,
      });
      continue;
    }

    // Common unpinned cluster island: balanced grid with row heights sized to tallest cards.
    const orderedIds = orderClusterMembers(
      members.map((member) => member.id),
      edges,
    );
    const orderedMembers = orderedIds
      .map((id) => sizedNodesById.get(id))
      .filter((member): member is SizedNode => member !== undefined);
    const count = orderedMembers.length;
    const cols = Math.ceil(Math.sqrt(count));
    const rows = Math.ceil(count / cols);

    const rowHeights = Array.from({ length: rows }, () => 0);
    for (let index = 0; index < count; index += 1) {
      const row = Math.floor(index / cols);
      const member = orderedMembers[index];
      if (!member) continue;
      rowHeights[row] = Math.max(rowHeights[row] ?? 0, member.height);
    }

    const rowTops: number[] = [];
    let nextRowTop = 0;
    for (let row = 0; row < rows; row += 1) {
      rowTops.push(nextRowTop);
      nextRowTop += (rowHeights[row] ?? NODE_HEIGHT) + NODE_GAP_Y + GAP_CUSHION;
    }

    const rawPositions = new Map<string, { x: number; y: number }>();
    let minLeft = Number.POSITIVE_INFINITY;
    let maxRight = Number.NEGATIVE_INFINITY;
    let minTop = Number.POSITIVE_INFINITY;
    let maxBottom = Number.NEGATIVE_INFINITY;

    for (let index = 0; index < count; index += 1) {
      const member = orderedMembers[index];
      if (!member) continue;
      const col = index % cols;
      const row = Math.floor(index / cols);
      const x = col * (NODE_WIDTH + NODE_GAP_X + GAP_CUSHION);
      const y = (rowTops[row] ?? 0) + member.height / 2;
      rawPositions.set(member.id, { x, y });
      minLeft = Math.min(minLeft, x - NODE_WIDTH / 2);
      maxRight = Math.max(maxRight, x + NODE_WIDTH / 2);
      minTop = Math.min(minTop, y - member.height / 2);
      maxBottom = Math.max(maxBottom, y + member.height / 2);
    }

    const boxLeft = minLeft - CLUSTER_PAD_X;
    const boxRight = maxRight + CLUSTER_PAD_X;
    const boxTop = minTop - CLUSTER_PAD_TOP;
    const boxBottom = maxBottom + CLUSTER_PAD_BOTTOM;
    const boxWidth = boxRight - boxLeft;
    const boxHeight = boxBottom - boxTop;
    const boxCenterX = (boxLeft + boxRight) / 2;
    const boxCenterY = (boxTop + boxBottom) / 2;

    const localPositions = new Map<string, { x: number; y: number }>();
    for (const [memberId, raw] of rawPositions) {
      localPositions.set(memberId, { x: raw.x - boxCenterX, y: raw.y - boxCenterY });
    }

    unpinnedIslands.push({
      id: islandId,
      memberCount: count,
      boxWidth,
      boxHeight,
      localPositions,
    });
  }

  for (const node of unclusteredNodes) {
    const islandId = `node:${node.id}`;
    islandForNode.set(node.id, islandId);
    if (node.pinned) {
      fixedBoxes.push({
        id: islandId,
        centerX: node.x,
        centerY: node.y,
        inflatedWidth: NODE_WIDTH + ISLAND_GAP,
        inflatedHeight: node.height + ISLAND_GAP,
        memberCount: 1,
      });
      continue;
    }

    unpinnedIslands.push({
      id: islandId,
      memberCount: 1,
      boxWidth: NODE_WIDTH,
      boxHeight: node.height,
      localPositions: new Map([[node.id, { x: 0, y: 0 }]]),
    });
  }

  // Cross-island edge affinity.
  const affinity = new Map<string, Map<string, number>>();
  const addAffinity = (fromIsland: string, toIsland: string): void => {
    const row = affinity.get(fromIsland) ?? new Map<string, number>();
    row.set(toIsland, (row.get(toIsland) ?? 0) + 1);
    affinity.set(fromIsland, row);
  };
  for (const edge of edges) {
    const fromIsland = islandForNode.get(edge.from_node_id);
    const toIsland = islandForNode.get(edge.to_node_id);
    if (!fromIsland || !toIsland || fromIsland === toIsland) continue;
    addAffinity(fromIsland, toIsland);
    addAffinity(toIsland, fromIsland);
  }

  // Step C: pack unpinned islands around fixed obstacles and connected neighbors.
  const placedBoxes: PlacementBox[] = [...fixedBoxes];
  const remaining = [...unpinnedIslands];
  let placedUnpinnedCount = 0;

  while (remaining.length > 0) {
    let selectedIndex = -1;
    let selectedScore = Number.NEGATIVE_INFINITY;
    let selectedCount = Number.NEGATIVE_INFINITY;
    let selectedId = "";

    for (let index = 0; index < remaining.length; index += 1) {
      const island = remaining[index];
      if (!island) continue;

      if (placedUnpinnedCount === 0) {
        // First unpinned island: larger clusters first, deterministic id tie-break.
        const better =
          selectedIndex === -1 ||
          island.memberCount > selectedCount ||
          (island.memberCount === selectedCount && compareIds(island.id, selectedId) < 0);
        if (better) {
          selectedIndex = index;
          selectedCount = island.memberCount;
          selectedId = island.id;
        }
        continue;
      }

      const islandAffinity = affinity.get(island.id);
      let score = 0;
      if (islandAffinity) {
        for (const placed of placedBoxes) {
          score += islandAffinity.get(placed.id) ?? 0;
        }
      }
      const better =
        selectedIndex === -1 ||
        score > selectedScore ||
        (score === selectedScore &&
          (island.memberCount > selectedCount ||
            (island.memberCount === selectedCount && compareIds(island.id, selectedId) < 0)));
      if (better) {
        selectedIndex = index;
        selectedScore = score;
        selectedCount = island.memberCount;
        selectedId = island.id;
      }
    }

    const island = remaining.splice(selectedIndex, 1)[0];
    if (!island) break;

    const islandAffinity = affinity.get(island.id);
    let connectedWeight = 0;
    let connectedX = 0;
    let connectedY = 0;
    for (const placed of placedBoxes) {
      const weight = islandAffinity?.get(placed.id) ?? 0;
      if (weight <= 0) continue;
      connectedWeight += weight;
      connectedX += placed.centerX * weight;
      connectedY += placed.centerY * weight;
    }

    let anchorX = 0;
    let anchorY = 0;
    let margin = ISLAND_GAP;
    if (connectedWeight > 0) {
      anchorX = connectedX / connectedWeight;
      anchorY = connectedY / connectedWeight;
    } else if (placedUnpinnedCount === 0) {
      anchorX = 0;
      anchorY = 0;
    } else {
      // Disconnected islands sit farther out so linked islands stay visibly clustered together.
      if (placedBoxes.length > 0) {
        anchorX =
          placedBoxes.reduce((sum, box) => sum + box.centerX, 0) / placedBoxes.length;
        anchorY =
          placedBoxes.reduce((sum, box) => sum + box.centerY, 0) / placedBoxes.length;
      }
      margin = ISLAND_GAP + NODE_GAP_X;
    }

    const inflatedWidth = island.boxWidth + margin;
    const inflatedHeight = island.boxHeight + margin;
    const candidateCenter = findFreeIslandCenter(
      anchorX,
      anchorY,
      inflatedWidth,
      inflatedHeight,
      placedBoxes,
    );

    placedBoxes.push({
      id: island.id,
      centerX: candidateCenter.x,
      centerY: candidateCenter.y,
      inflatedWidth,
      inflatedHeight,
      memberCount: island.memberCount,
    });
    placedUnpinnedCount += 1;

    for (const [memberId, local] of island.localPositions) {
      worldPositions.set(memberId, {
        x: round2(local.x + candidateCenter.x),
        y: round2(local.y + candidateCenter.y),
      });
    }
  }

  // Step D: final hard AABB verification pass on unpinned nodes.
  const allBoxes: NodeBox[] = nodes.map((node) => {
    const height = node.height ?? NODE_HEIGHT;
    if (node.pinned) {
      return { id: node.id, x: node.x, y: node.y, height, pinned: true };
    }
    const position = worldPositions.get(node.id) ?? { x: node.x, y: node.y };
    return { id: node.id, x: position.x, y: position.y, height, pinned: false };
  });

  for (const box of allBoxes) {
    if (box.pinned) continue;
    while (
      allBoxes.some(
        (other) =>
          other !== box &&
          !boxesSeparated(
            box,
            other,
            STEP_D_VERIFY_GAP + GAP_CUSHION,
            STEP_D_VERIFY_GAP + GAP_CUSHION,
          ),
      )
    ) {
      const free = findFreeNodePosition(box, allBoxes);
      box.x = free.x;
      box.y = free.y;
      worldPositions.set(box.id, { x: box.x, y: box.y });
    }
  }

  const results: LayoutResult[] = [];
  for (const node of nodes) {
    if (node.pinned) continue;
    const box = allBoxes.find((item) => item.id === node.id);
    const position = box ?? worldPositions.get(node.id) ?? { x: node.x, y: node.y };
    results.push({ id: node.id, x: round2(position.x), y: round2(position.y) });
  }

  return results;
}
