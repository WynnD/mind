import { describe, expect, test } from "bun:test";
import {
  CLUSTER_PAD_BOTTOM,
  CLUSTER_PAD_TOP,
  CLUSTER_PAD_X,
  ISLAND_GAP,
  NODE_GAP_X,
  NODE_GAP_Y,
  NODE_HEIGHT,
  NODE_WIDTH,
  OVERVIEW_CARD_HEIGHT,
  OVERVIEW_CARD_WIDTH,
  OVERVIEW_GAP,
  OVERVIEW_OUTLIER_HEIGHT,
  OVERVIEW_OUTLIER_WIDTH,
  SOURCE_IMAGE_HEIGHT,
  assignEdgeHandles,
  buildOverviewBridges,
  chooseEdgeHandles,
  computeOverviewLayout,
  computeTidyLayout,
  estimateNodeHeight,
  zoomStageFor,
  type HandleAssignmentInput,
  type LayoutEdge,
  type LayoutNode,
  type NodeCenter,
  type OverviewBoxInput,
} from "../web/src/layout";

function node(
  id: string,
  x: number,
  y: number,
  pinned = false,
  clusterId: string | null = null,
  height = NODE_HEIGHT,
): LayoutNode {
  return { id, x, y, pinned, cluster_id: clusterId, height };
}

function distance(first: { x: number; y: number }, second: { x: number; y: number }): number {
  return Math.hypot(first.x - second.x, first.y - second.y);
}

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function nodeBox(position: { x: number; y: number }, height: number): Box {
  return {
    left: position.x - NODE_WIDTH / 2,
    right: position.x + NODE_WIDTH / 2,
    top: position.y - height / 2,
    bottom: position.y + height / 2,
  };
}

function paddedClusterBox(members: Array<{ position: { x: number; y: number }; height: number }>): Box {
  const minLeft = Math.min(...members.map((member) => member.position.x - NODE_WIDTH / 2));
  const maxRight = Math.max(...members.map((member) => member.position.x + NODE_WIDTH / 2));
  const minTop = Math.min(...members.map((member) => member.position.y - member.height / 2));
  const maxBottom = Math.max(...members.map((member) => member.position.y + member.height / 2));
  return {
    left: minLeft - CLUSTER_PAD_X,
    right: maxRight + CLUSTER_PAD_X,
    top: minTop - CLUSTER_PAD_TOP,
    bottom: maxBottom + CLUSTER_PAD_BOTTOM,
  };
}

function horizontalGap(first: Box, second: Box): number {
  return Math.max(first.left - second.right, second.left - first.right);
}

function verticalGap(first: Box, second: Box): number {
  return Math.max(first.top - second.bottom, second.top - first.bottom);
}

function boxesOverlap(first: Box, second: Box): boolean {
  return (
    first.left < second.right &&
    second.left < first.right &&
    first.top < second.bottom &&
    second.top < first.bottom
  );
}

function positionMap(result: Array<{ id: string; x: number; y: number }>): Map<string, { x: number; y: number }> {
  return new Map(result.map((item) => [item.id, { x: item.x, y: item.y }]));
}

describe("estimateNodeHeight", () => {
  test("returns tall height only for source cards with an image_url", () => {
    expect(
      estimateNodeHeight({ kind: "source", source: { image_url: "https://example.com/photo.jpg" } }),
    ).toBe(SOURCE_IMAGE_HEIGHT);
    expect(estimateNodeHeight({ kind: "source", source: { image_url: null } })).toBe(NODE_HEIGHT);
    expect(estimateNodeHeight({ kind: "idea", source: { image_url: "https://example.com/photo.jpg" } })).toBe(
      NODE_HEIGHT,
    );
    expect(estimateNodeHeight({})).toBe(NODE_HEIGHT);
  });
});

describe("zoomStageFor", () => {
  test("maps zoom thresholds to overview, scan, and detail", () => {
    expect(zoomStageFor(0.15)).toBe("overview");
    expect(zoomStageFor(0.499)).toBe("overview");
    expect(zoomStageFor(0.5)).toBe("scan");
    expect(zoomStageFor(0.68)).toBe("scan");
    expect(zoomStageFor(0.849)).toBe("scan");
    expect(zoomStageFor(0.85)).toBe("detail");
    expect(zoomStageFor(1)).toBe("detail");
    expect(zoomStageFor(1.6)).toBe("detail");
  });
});

describe("buildOverviewBridges", () => {
  test("ignores intra-cluster links and aggregates cross-cluster bridges", () => {
    const nodes = [
      { id: "a1", cluster_id: "ca" },
      { id: "a2", cluster_id: "ca" },
      { id: "b1", cluster_id: "cb" },
      { id: "b2", cluster_id: "cb" },
      { id: "loose", cluster_id: null },
    ];
    const edges = [
      { id: "intra", from_node_id: "a1", to_node_id: "a2", relation: "supports", strength: 3 },
      { id: "ab-1", from_node_id: "a1", to_node_id: "b1", relation: "supports", strength: 1 },
      { id: "ab-2", from_node_id: "b2", to_node_id: "a2", relation: "contradicts", strength: 3 },
      { id: "ab-3", from_node_id: "a1", to_node_id: "b2", relation: "same_pattern", strength: 2 },
      { id: "loose-a", from_node_id: "loose", to_node_id: "a2", relation: "part_of", strength: 2 },
    ];

    const bridges = buildOverviewBridges(nodes, edges, new Set(["ca", "cb"]), "frame:");

    expect(
      bridges.map((bridge) => ({
        source: bridge.source,
        target: bridge.target,
        count: bridge.count,
        maxStrength: bridge.maxStrength,
        topRelation: bridge.topRelation,
      })),
    ).toEqual([
      {
        source: "frame:ca",
        target: "frame:cb",
        count: 3,
        maxStrength: 3,
        topRelation: "contradicts",
      },
      {
        source: "frame:ca",
        target: "loose",
        count: 1,
        maxStrength: 2,
        topRelation: "part_of",
      },
    ]);
    expect(new Set(bridges.map((bridge) => bridge.id)).size).toBe(2);
  });

  test("preserves unclustered endpoints, clamps strengths, and sorts deterministically", () => {
    const nodes = [
      { id: "a1", cluster_id: "ca" },
      { id: "loose-b", cluster_id: null },
      { id: "loose-a", cluster_id: null },
      { id: "inactive", cluster_id: "cx" },
    ];
    const edges = [
      { id: "e1", from_node_id: "loose-b", to_node_id: "loose-a", relation: "manual", strength: 0 },
      { id: "e2", from_node_id: "inactive", to_node_id: "a1", relation: "supports", strength: 9 },
    ];

    const forward = buildOverviewBridges(nodes, edges, new Set(["ca"]), "frame:");
    const reversed = buildOverviewBridges(nodes, [...edges].reverse(), new Set(["ca"]), "frame:");

    expect(forward.map((bridge) => bridge.id)).toEqual(reversed.map((bridge) => bridge.id));
    expect(
      forward.map((bridge) => ({
        source: bridge.source,
        target: bridge.target,
        count: bridge.count,
        maxStrength: bridge.maxStrength,
        topRelation: bridge.topRelation,
      })),
    ).toEqual([
      {
        source: "frame:ca",
        target: "inactive",
        count: 1,
        maxStrength: 3,
        topRelation: "supports",
      },
      {
        source: "loose-a",
        target: "loose-b",
        count: 1,
        maxStrength: 1,
        topRelation: "manual",
      },
    ]);
  });
});

describe("computeOverviewLayout", () => {
  function overviewSeparated(first: { centerX: number; centerY: number; width: number; height: number }, second: { centerX: number; centerY: number; width: number; height: number }): boolean {
    const dx = Math.abs(first.centerX - second.centerX);
    const dy = Math.abs(first.centerY - second.centerY);
    return (
      dx >= (first.width + second.width) / 2 + OVERVIEW_GAP ||
      dy >= (first.height + second.height) / 2 + OVERVIEW_GAP
    );
  }

  test("returns an empty map when there are no boxes", () => {
    expect(computeOverviewLayout([]).size).toBe(0);
  });

  test("packs five scattered boxes into centered landscape rows deterministically", () => {
    const boxes: OverviewBoxInput[] = [
      { id: "e", centerX: -50, centerY: 1700, width: OVERVIEW_CARD_WIDTH, height: OVERVIEW_CARD_HEIGHT },
      { id: "b", centerX: -100, centerY: 500, width: OVERVIEW_CARD_WIDTH, height: OVERVIEW_CARD_HEIGHT },
      { id: "d", centerX: 50, centerY: 1300, width: OVERVIEW_CARD_WIDTH, height: OVERVIEW_CARD_HEIGHT },
      { id: "a", centerX: 300, centerY: 100, width: OVERVIEW_CARD_WIDTH, height: OVERVIEW_CARD_HEIGHT },
      { id: "c", centerX: 200, centerY: 900, width: OVERVIEW_CARD_WIDTH, height: OVERVIEW_CARD_HEIGHT },
    ];
    const layout = computeOverviewLayout(boxes);

    const rects = [...layout.values()];
    expect(rects).toHaveLength(5);
    for (const box of boxes) {
      const rect = layout.get(box.id);
      expect(rect).toBeDefined();
      if (!rect) continue;
      expect(rect.width).toBe(box.width);
      expect(rect.height).toBe(box.height);
      expect(rect.x).toBeCloseTo(rect.centerX - rect.width / 2, 2);
      expect(rect.y).toBeCloseTo(rect.centerY - rect.height / 2, 2);
    }

    for (let first = 0; first < rects.length; first += 1) {
      for (let second = first + 1; second < rects.length; second += 1) {
        expect(overviewSeparated(rects[first]!, rects[second]!)).toBe(true);
      }
    }

    // Constellation stays anchored on the input midpoint (originX=100, originY=900) so zooming from
    // Overview into Scan/Detail does not jump across the canvas.
    // Top row has three boxes (b, c, a left-to-right); bottom row has two centered beneath it (e, d).
    expect(layout.get("b")).toMatchObject({ centerX: -1020, centerY: 490 });
    expect(layout.get("c")).toMatchObject({ centerX: 100, centerY: 490 });
    expect(layout.get("a")).toMatchObject({ centerX: 1220, centerY: 490 });
    expect(layout.get("e")).toMatchObject({ centerX: -460, centerY: 1310 });
    expect(layout.get("d")).toMatchObject({ centerX: 660, centerY: 1310 });

    const minLeft = Math.min(...rects.map((rect) => rect.x));
    const maxRight = Math.max(...rects.map((rect) => rect.x + rect.width));
    const minTop = Math.min(...rects.map((rect) => rect.y));
    const maxBottom = Math.max(...rects.map((rect) => rect.y + rect.height));
    const totalWidth = maxRight - minLeft;
    const totalHeight = maxBottom - minTop;
    expect(totalWidth).toBe(3160);
    expect(totalHeight).toBe(1440);
    expect(totalWidth).toBeGreaterThan(totalHeight);
    expect((minLeft + maxRight) / 2).toBe(100);
    expect((minTop + maxBottom) / 2).toBe(900);

    const reversed = computeOverviewLayout([...boxes].reverse());
    for (const box of boxes) {
      expect(reversed.get(box.id)).toEqual(layout.get(box.id));
    }
  });

  test("separates overlapping centroids of mixed box sizes with at least OVERVIEW_GAP and is deterministic", () => {
    const boxes: OverviewBoxInput[] = [
      {
        id: "cluster-a",
        centerX: 0,
        centerY: 0,
        width: OVERVIEW_CARD_WIDTH,
        height: OVERVIEW_CARD_HEIGHT,
      },
      {
        id: "cluster-b",
        centerX: 0,
        centerY: 0,
        width: OVERVIEW_CARD_WIDTH,
        height: OVERVIEW_CARD_HEIGHT,
      },
      {
        id: "cluster-c",
        centerX: 120,
        centerY: -80,
        width: OVERVIEW_CARD_WIDTH,
        height: OVERVIEW_CARD_HEIGHT,
      },
      {
        id: "loose",
        centerX: 40,
        centerY: 20,
        width: OVERVIEW_OUTLIER_WIDTH,
        height: OVERVIEW_OUTLIER_HEIGHT,
      },
    ];

    const layout = computeOverviewLayout(boxes);
    const rects = [...layout.values()];

    expect(rects).toHaveLength(boxes.length);
    for (const box of boxes) {
      const rect = layout.get(box.id);
      expect(rect).toBeDefined();
      if (!rect) continue;
      expect(rect.width).toBe(box.width);
      expect(rect.height).toBe(box.height);
      expect(rect.x).toBeCloseTo(rect.centerX - rect.width / 2, 2);
      expect(rect.y).toBeCloseTo(rect.centerY - rect.height / 2, 2);
    }

    for (let first = 0; first < rects.length; first += 1) {
      for (let second = first + 1; second < rects.length; second += 1) {
        expect(overviewSeparated(rects[first]!, rects[second]!)).toBe(true);
      }
    }

    // Equal-centroid ties sort by id, and the lone outlier row is centered beneath the card row
    // around the input midpoint (originX=60, originY=-30).
    expect(layout.get("cluster-a")).toMatchObject({ centerX: -1060, centerY: -250 });
    expect(layout.get("cluster-b")).toMatchObject({ centerX: 60, centerY: -250 });
    expect(layout.get("cluster-c")).toMatchObject({ centerX: 1180, centerY: -250 });
    expect(layout.get("loose")).toMatchObject({ centerX: 60, centerY: 380 });
    expect(
      overviewSeparated(layout.get("cluster-a")!, layout.get("cluster-b")!),
    ).toBe(true);

    const reversed = computeOverviewLayout([...boxes].reverse());
    for (const box of boxes) {
      expect(reversed.get(box.id)).toEqual(layout.get(box.id));
    }
  });
});

describe("chooseEdgeHandles", () => {
  test("routes edges to the nearest facing side in all four directions", () => {
    expect(chooseEdgeHandles({ x: 0, y: 0 }, { x: 400, y: 0 })).toEqual({
      sourceHandle: "right",
      targetHandle: "left",
    });
    expect(chooseEdgeHandles({ x: 400, y: 0 }, { x: 0, y: 0 })).toEqual({
      sourceHandle: "left",
      targetHandle: "right",
    });
    expect(chooseEdgeHandles({ x: 0, y: 0 }, { x: 0, y: 400 })).toEqual({
      sourceHandle: "bottom",
      targetHandle: "top",
    });
    expect(chooseEdgeHandles({ x: 0, y: 400 }, { x: 0, y: 0 })).toEqual({
      sourceHandle: "top",
      targetHandle: "bottom",
    });
  });

  test("uses raw unskewed displacement rather than card aspect ratio", () => {
    // dx=300, dy=270: 300 >= 270, so right->left wins regardless of card heights.
    expect(
      chooseEdgeHandles(
        { x: 0, y: 0, width: NODE_WIDTH, height: SOURCE_IMAGE_HEIGHT },
        { x: 300, y: 270, width: NODE_WIDTH, height: NODE_HEIGHT },
      ),
    ).toEqual({ sourceHandle: "right", targetHandle: "left" });
    expect(
      chooseEdgeHandles(
        { x: 0, y: 0, width: NODE_WIDTH, height: NODE_HEIGHT },
        { x: 300, y: 270, width: NODE_WIDTH, height: SOURCE_IMAGE_HEIGHT },
      ),
    ).toEqual({ sourceHandle: "right", targetHandle: "left" });

    // dx=270, dy=300: 300 > 270, so bottom->top wins regardless of card heights.
    expect(
      chooseEdgeHandles(
        { x: 0, y: 0, width: NODE_WIDTH, height: SOURCE_IMAGE_HEIGHT },
        { x: 270, y: 300, width: NODE_WIDTH, height: NODE_HEIGHT },
      ),
    ).toEqual({ sourceHandle: "bottom", targetHandle: "top" });
    expect(
      chooseEdgeHandles(
        { x: 270, y: 300, width: NODE_WIDTH, height: NODE_HEIGHT },
        { x: 0, y: 0, width: NODE_WIDTH, height: SOURCE_IMAGE_HEIGHT },
      ),
    ).toEqual({ sourceHandle: "top", targetHandle: "bottom" });
  });
});

describe("assignEdgeHandles", () => {
  test("unambiguous horizontal and vertical edges use exact facing opposite sides", () => {
    const centers = new Map<string, NodeCenter>([
      ["a", { x: 0, y: 0 }],
      ["right", { x: 500, y: 40 }],
      ["down", { x: 40, y: 500 }],
      ["left", { x: -500, y: 0 }],
      ["up", { x: 0, y: -500 }],
    ]);
    const edges: HandleAssignmentInput[] = [
      { id: "e-right", from_node_id: "a", to_node_id: "right" },
      { id: "e-down", from_node_id: "a", to_node_id: "down" },
      { id: "e-left", from_node_id: "a", to_node_id: "left" },
      { id: "e-up", from_node_id: "a", to_node_id: "up" },
    ];

    const assignments = assignEdgeHandles(edges, centers);
    expect(assignments.get("e-right")).toEqual({
      sourceHandle: "right",
      targetHandle: "left",
    });
    expect(assignments.get("e-down")).toEqual({
      sourceHandle: "bottom",
      targetHandle: "top",
    });
    expect(assignments.get("e-left")).toEqual({
      sourceHandle: "left",
      targetHandle: "right",
    });
    expect(assignments.get("e-up")).toEqual({
      sourceHandle: "top",
      targetHandle: "bottom",
    });
  });

  test("hub spreads downward-diagonal edges across bottom, right, and left handles", () => {
    const centers = new Map<string, NodeCenter>([
      ["hub", { x: 0, y: 0 }],
      ["near", { x: 28, y: 413 }],
      ["right", { x: 474, y: 409 }],
      ["left", { x: -292, y: 372 }],
    ]);
    const edges: HandleAssignmentInput[] = [
      { id: "e1", from_node_id: "hub", to_node_id: "near" },
      { id: "e2", from_node_id: "hub", to_node_id: "right" },
      { id: "e3", from_node_id: "hub", to_node_id: "left" },
    ];

    const assignments = assignEdgeHandles(edges, centers);
    const hubSides = edges.map((edge) => assignments.get(edge.id)!.sourceHandle);
    expect(hubSides.sort()).toEqual(["bottom", "left", "right"]);
  });

  test("skips edges whose endpoints are missing from the center map", () => {
    const centers = new Map<string, NodeCenter>([["a", { x: 0, y: 0 }]]);
    const assignments = assignEdgeHandles(
      [{ id: "missing", from_node_id: "a", to_node_id: "ghost" }],
      centers,
    );
    expect(assignments.has("missing")).toBe(false);
  });
});

describe("computeTidyLayout", () => {
  test("pinned nodes never move and are not returned", () => {
    const pinned = node("pinned", 0, 0, true);
    const loose = node("loose", 0, 0);
    const result = computeTidyLayout([pinned, loose], [], []);

    expect(result.map((item) => item.id)).toEqual(["loose"]);
    expect([pinned.x, pinned.y]).toEqual([0, 0]);

    const moved = result[0]!;
    expect(distance(moved, pinned)).toBeGreaterThan(200);

    const clusterNodes = [
      node("pinned-cluster", 100, -200, true, "c1"),
      node("u1", 0, 0, false, "c1"),
      node("u2", 10, 5, false, "c1"),
      node("outside", 0, 0),
    ];
    const clusterResult = computeTidyLayout(clusterNodes, [], [{ id: "c1" }]);

    expect(clusterResult.map((item) => item.id).sort()).toEqual(["outside", "u1", "u2"]);
    expect([clusterNodes[0]!.x, clusterNodes[0]!.y]).toEqual([100, -200]);
  });

  test("overlapping unpinned nodes including tall image sources end with zero AABB overlap", () => {
    const tallHeight = estimateNodeHeight({
      kind: "source",
      source: { image_url: "https://example.com/tall.jpg" },
    });
    const heights = new Map([
      ["tall-a", tallHeight],
      ["tall-b", SOURCE_IMAGE_HEIGHT],
    ]);
    const result = computeTidyLayout(
      [
        node("tall-a", 0, 0, false, null, heights.get("tall-a")!),
        node("tall-b", 0, 0, false, null, heights.get("tall-b")!),
      ],
      [],
      [],
    );

    expect(result).toHaveLength(2);
    const positions = positionMap(result);
    const boxes = result.map((item) => ({
      id: item.id,
      box: nodeBox(positions.get(item.id)!, heights.get(item.id)!),
    }));
    for (let first = 0; first < boxes.length; first += 1) {
      for (let second = first + 1; second < boxes.length; second += 1) {
        const a = boxes[first]!.box;
        const b = boxes[second]!.box;
        expect(boxesOverlap(a, b)).toBe(false);
        expect(horizontalGap(a, b) >= NODE_GAP_X || verticalGap(a, b) >= NODE_GAP_Y).toBe(true);
      }
    }

    const clusterHeights = new Map([
      ["i1", NODE_HEIGHT],
      ["i2", NODE_HEIGHT],
      ["i3", SOURCE_IMAGE_HEIGHT],
      ["i4", NODE_HEIGHT],
    ]);
    const clusterNodes = [
      node("i1", 0, 0, false, "c", clusterHeights.get("i1")!),
      node("i2", 0, 0, false, "c", clusterHeights.get("i2")!),
      node("i3", 0, 0, false, "c", clusterHeights.get("i3")!),
      node("i4", 0, 0, false, "c", clusterHeights.get("i4")!),
    ];
    const clusterResult = computeTidyLayout(clusterNodes, [], [{ id: "c" }]);
    expect(clusterResult).toHaveLength(4);
    const clusterPositions = positionMap(clusterResult);
    const clusterBoxes = clusterResult.map((item) => ({
      id: item.id,
      box: nodeBox(clusterPositions.get(item.id)!, clusterHeights.get(item.id)!),
    }));
    for (let first = 0; first < clusterBoxes.length; first += 1) {
      for (let second = first + 1; second < clusterBoxes.length; second += 1) {
        const a = clusterBoxes[first]!.box;
        const b = clusterBoxes[second]!.box;
        expect(boxesOverlap(a, b)).toBe(false);
        expect(horizontalGap(a, b) >= NODE_GAP_X || verticalGap(a, b) >= NODE_GAP_Y).toBe(true);
      }
    }
  });

  test("11-node, 3-cluster board has zero cluster-frame overlap and zero node overlap", () => {
    const tallSourceHeight = estimateNodeHeight({
      kind: "source",
      source: { image_url: "https://example.com/cover.png" },
    });
    const members = [
      node("capture-1", 0, 0, false, "capture"),
      node("capture-2", 40, 20, false, "capture"),
      node("capture-3", -60, 20, false, "capture"),
      node("capture-4", 0, -40, false, "capture"),
      node("problem-1", 0, 0, false, "problem", tallSourceHeight),
      node("problem-2", 60, 0, false, "problem"),
      node("problem-3", -60, 0, false, "problem"),
      node("problem-4", 0, 80, false, "problem"),
      node("reading-1", 0, 0, false, "reading"),
      node("reading-2", 50, 10, false, "reading"),
      node("reading-3", -50, -10, false, "reading"),
    ];
    const edges: LayoutEdge[] = [
      { from_node_id: "capture-1", to_node_id: "problem-2" },
      { from_node_id: "problem-1", to_node_id: "reading-1" },
      { from_node_id: "capture-4", to_node_id: "problem-4" },
      { from_node_id: "reading-2", to_node_id: "capture-2" },
    ];
    const clusters = [{ id: "capture" }, { id: "problem" }, { id: "reading" }];

    const result = computeTidyLayout(members, edges, clusters);
    expect(result).toHaveLength(11);
    const positions = positionMap(result);
    const heightsById = new Map(members.map((member) => [member.id, member.height ?? NODE_HEIGHT]));

    const boxes = members.map((member) => ({
      id: member.id,
      box: nodeBox(positions.get(member.id)!, heightsById.get(member.id)!),
    }));
    for (let first = 0; first < boxes.length; first += 1) {
      for (let second = first + 1; second < boxes.length; second += 1) {
        const a = boxes[first]!.box;
        const b = boxes[second]!.box;
        expect(boxesOverlap(a, b)).toBe(false);
      }
    }

    const clusterIds = ["capture", "problem", "reading"];
    const clusterBoxes = clusterIds.map((clusterId) => {
      const clusterMembers = members
        .filter((member) => member.cluster_id === clusterId)
        .map((member) => ({
          position: positions.get(member.id)!,
          height: heightsById.get(member.id)!,
        }));
      return paddedClusterBox(clusterMembers);
    });

    expect(clusterBoxes).toHaveLength(3);
    for (let first = 0; first < clusterBoxes.length; first += 1) {
      for (let second = first + 1; second < clusterBoxes.length; second += 1) {
        const a = clusterBoxes[first]!;
        const b = clusterBoxes[second]!;
        expect(boxesOverlap(a, b)).toBe(false);
        expect(Math.max(horizontalGap(a, b), verticalGap(a, b))).toBeGreaterThanOrEqual(ISLAND_GAP - 1);
      }
    }
  });

  test("linked unpinned nodes and clusters end closer together than disconnected ones", () => {
    const linked = computeTidyLayout(
      [node("a", 0, 0), node("b", 900, 0)],
      [{ from_node_id: "a", to_node_id: "b" }],
      [],
    );
    const unlinked = computeTidyLayout([node("a", 0, 0), node("b", 900, 0)], [], []);

    expect(linked).toHaveLength(2);
    expect(unlinked).toHaveLength(2);
    expect(distance(linked[0]!, linked[1]!)).toBeLessThan(distance(unlinked[0]!, unlinked[1]!));

    const clusterNodes = () => [
      node("a1", 0, 0, false, "ca"),
      node("a2", 0, 0, false, "ca"),
      node("b1", 0, 0, false, "cb"),
      node("b2", 0, 0, false, "cb"),
    ];
    const linkedClusters = computeTidyLayout(
      clusterNodes(),
      [{ from_node_id: "a1", to_node_id: "b1" }],
      [{ id: "ca" }, { id: "cb" }],
    );
    const unlinkedClusters = computeTidyLayout(clusterNodes(), [], [{ id: "ca" }, { id: "cb" }]);

    const centroid = (
      items: Array<{ id: string; x: number; y: number }>,
      ids: string[],
    ): { x: number; y: number } => {
      const lookup = positionMap(items);
      const sum = ids.reduce(
        (accumulator, id) => {
          const point = lookup.get(id);
          if (!point) throw new Error(`missing layout result for ${id}`);
          return { x: accumulator.x + point.x, y: accumulator.y + point.y };
        },
        { x: 0, y: 0 },
      );
      return { x: sum.x / ids.length, y: sum.y / ids.length };
    };

    expect(
      distance(
        centroid(linkedClusters, ["a1", "a2"]),
        centroid(linkedClusters, ["b1", "b2"]),
      ),
    ).toBeLessThan(
      distance(
        centroid(unlinkedClusters, ["a1", "a2"]),
        centroid(unlinkedClusters, ["b1", "b2"]),
      ),
    );
  });

  test("places unpinned siblings in tight Ring-1 slots around a fractional pinned tall source", () => {
    const pinnedSource = node("src", 2153.21, 1136.11, true, "c1", SOURCE_IMAGE_HEIGHT);
    const ideaA = node("a", 0, 0, false, "c1");
    const ideaB = node("b", 0, 0, false, "c1");
    const ideaC = node("c", 0, 0, false, "c1");
    const result = computeTidyLayout([pinnedSource, ideaA, ideaB, ideaC], [], [{ id: "c1" }]);

    expect(result).toHaveLength(3);
    for (const placed of result) {
      const dx = Math.abs(placed.x - pinnedSource.x);
      const dy = Math.abs(placed.y - pinnedSource.y);
      // Must land in Ring 1 (~321px horizontally or ~393px vertically), never skipping to Ring 2 (~640px+).
      expect(dx).toBeLessThanOrEqual(NODE_WIDTH + NODE_GAP_X + 2);
      expect(dy).toBeLessThanOrEqual(SOURCE_IMAGE_HEIGHT + NODE_GAP_Y + 2);
    }
  });
});
