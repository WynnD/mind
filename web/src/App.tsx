import {
  Background,
  ConnectionMode,
  Controls,
  MarkerType,
  ReactFlow,
  ReactFlowProvider,
  applyNodeChanges,
  useStore,
  type Edge,
  type Node,
  type NodeChange,
  type NodeTypes,
  useReactFlow,
} from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { HelpCircle, Lightbulb, Loader2, X } from "lucide-react";
import {
  ApiError,
  addSource,
  archiveCluster,
  archiveNode,
  approveProposal,
  captureThought,
  createEdge,
  createInsight,
  createNode,
  createTask,
  deleteEdge,
  deleteSuggestion,
  deleteTask,
  dismissClusterResearch,
  dismissInsight,
  dismissNodeResearch,
  discoverInsights,
  draftInsight,
  generateSuggestions,
  getGraph,
  getAuthStatus,
  getSnapshotDetail,
  applyTweak,
  logout,
  organizeBoard,
  promoteInsight,
  promoteSuggestion,
  rejectProposal,
  respondToSuggestion,
  researchCluster,
  researchNode,
  restoreSnapshot,
  updatePositions,
  updateCluster,
  updateEdge,
  updateInsight,
  updateNode,
  updateSuggestion,
  updateTask,
  uploadMedia,
  type EdgeStrength,
  type GraphState,
  type Insight,
  type InsightPatch,
  type MindNode,
  type NewInsightInput,
  type NewTaskInput,
  type NodePatch,
  type ResearchBrief,
  type SnapshotDetailResponse,
  type TaskPatch,
} from "./api";
import { ChecklistPanel } from "./components/ChecklistPanel";
import { ClusterFrameNode } from "./components/ClusterFrameNode";
import { IdeaNode } from "./components/IdeaNode";
import { InspectorDrawer, type Selection } from "./components/InspectorDrawer";
import { InsightsDrawer } from "./components/InsightsDrawer";
import { ListDrawer } from "./components/ListDrawer";
import { LoginScreen } from "./components/LoginScreen";
import { ProposalDrawer } from "./components/ProposalDrawer";
import { SourceNode } from "./components/SourceNode";
import { TimelineBar } from "./components/TimelineBar";
import { TopBar } from "./components/TopBar";
import {
  CLUSTER_PAD_BOTTOM,
  CLUSTER_PAD_TOP,
  CLUSTER_PAD_X,
  NODE_HEIGHT,
  NODE_WIDTH,
  OVERVIEW_CARD_HEIGHT,
  OVERVIEW_CARD_WIDTH,
  OVERVIEW_OUTLIER_HEIGHT,
  OVERVIEW_OUTLIER_WIDTH,
  assignEdgeHandles,
  buildOverviewBridges,
  computeOverviewLayout,
  computeTidyLayout,
  estimateNodeHeight,
  zoomStageFor,
  type LayoutResult,
  type OverviewBoxInput,
  type OverviewBoxRect,
  type ZoomStage,
} from "./layout";

const FRAME_PREFIX = "frame:";
const CLUSTER_COLORS = ["#58a6ff", "#bc8cff", "#3fb950", "#d29922", "#db6d28", "#e85d9e"];
const OVERVIEW_FIT_PADDING = { top: 0.06, right: 0.06, bottom: 0.16, left: 0.06 } as const;

const RELATION_COLORS: Record<string, string> = {
  combines_with: "#58a6ff",
  supports: "#3fb950",
  contradicts: "#f85149",
  part_of: "#bc8cff",
  same_pattern: "#d29922",
  manual: "#8b949e",
};

const NODE_TYPES: NodeTypes = {
  idea: IdeaNode,
  source: SourceNode,
  clusterFrame: ClusterFrameNode,
};

function clusterColor(clusterId: string | null): string {
  if (clusterId === null) return "#30363d";
  let hash = 0;
  for (const char of clusterId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return CLUSTER_COLORS[hash % CLUSTER_COLORS.length] ?? "#30363d";
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function prettyRelation(relation: string): string {
  return relation.replaceAll("_", " ");
}

function activeClusterIdSet(graph: GraphState): Set<string> {
  return new Set(
    graph.clusters
      .filter((cluster) => graph.nodes.some((node) => node.cluster_id === cluster.id))
      .map((cluster) => cluster.id),
  );
}

function clusterFrameBounds(members: MindNode[]): { x: number; y: number; width: number; height: number } {
  const minLeft = Math.min(...members.map((node) => node.x - NODE_WIDTH / 2));
  const maxRight = Math.max(...members.map((node) => node.x + NODE_WIDTH / 2));
  const minTop = Math.min(...members.map((node) => node.y - estimateNodeHeight(node) / 2));
  const maxBottom = Math.max(...members.map((node) => node.y + estimateNodeHeight(node) / 2));
  return {
    x: minLeft - CLUSTER_PAD_X,
    y: minTop - CLUSTER_PAD_TOP,
    width: maxRight - minLeft + CLUSTER_PAD_X * 2,
    height: maxBottom - minTop + CLUSTER_PAD_TOP + CLUSTER_PAD_BOTTOM,
  };
}

function researchCompletionToast(title: string, research: ResearchBrief | null): string | null {
  if (research === null) return null;
  if (research.status === "ready") {
    const sourceCount = research.auto_added_source_ids.length;
    return `Research ready for "${title}"${sourceCount > 0 ? ` (+${sourceCount} sources)` : ""}`;
  }
  if (research.status === "skipped") return `No strong sources found for "${title}"`;
  if (research.status === "error") return `Research failed for "${title}"`;
  return null;
}

function buildFlowNodes(
  graph: GraphState,
  selection: Selection | null,
  highlightedIds: string[],
  activeTheme: string | null,
  onSelectTheme: (theme: string) => void,
  researchingIds: string[],
  zoomStage: ZoomStage,
  activeInsightStepMap: Map<string, number>,
  pickingOrderMap: Map<string, number>,
  onZoomToCluster: (clusterId: string) => void,
  onInspectCluster: (clusterId: string) => void,
): Node[] {
  const activeClusterIds = activeClusterIdSet(graph);
  const spotlightActive = activeInsightStepMap.size > 0;
  const sourceIds = new Set(graph.nodes.filter((node) => node.kind === "source").map((node) => node.id));
  const linkedSources = new Map<string, Set<string>>();
  for (const edge of graph.edges) {
    const fromIsSource = sourceIds.has(edge.from_node_id);
    const toIsSource = sourceIds.has(edge.to_node_id);
    if (fromIsSource && !toIsSource) {
      const set = linkedSources.get(edge.to_node_id) ?? new Set<string>();
      set.add(edge.from_node_id);
      linkedSources.set(edge.to_node_id, set);
    } else if (toIsSource && !fromIsSource) {
      const set = linkedSources.get(edge.from_node_id) ?? new Set<string>();
      set.add(edge.to_node_id);
      linkedSources.set(edge.from_node_id, set);
    }
  }

  const taskCountsByNode = new Map<string, { todo: number; done: number; total: number }>();
  for (const task of graph.tasks) {
    for (const nodeId of task.linked_node_ids) {
      const counts = taskCountsByNode.get(nodeId) ?? { todo: 0, done: 0, total: 0 };
      if (task.status === "todo") counts.todo += 1;
      else if (task.status === "done") counts.done += 1;
      counts.total += 1;
      taskCountsByNode.set(nodeId, counts);
    }
  }

  const overviewRectById = new Map<string, OverviewBoxRect>();
  if (zoomStage === "overview") {
    const overviewBoxes: OverviewBoxInput[] = [];
    for (const cluster of graph.clusters) {
      const members = graph.nodes.filter((node) => node.cluster_id === cluster.id);
      if (members.length === 0) continue;
      const box = clusterFrameBounds(members);
      overviewBoxes.push({
        id: `${FRAME_PREFIX}${cluster.id}`,
        centerX: box.x + box.width / 2,
        centerY: box.y + box.height / 2,
        width: OVERVIEW_CARD_WIDTH,
        height: OVERVIEW_CARD_HEIGHT,
      });
    }
    for (const node of graph.nodes) {
      const clustered = node.cluster_id !== null && activeClusterIds.has(node.cluster_id);
      if (clustered) continue;
      overviewBoxes.push({
        id: node.id,
        centerX: node.x,
        centerY: node.y,
        width: OVERVIEW_OUTLIER_WIDTH,
        height: OVERVIEW_OUTLIER_HEIGHT,
      });
    }
    for (const [id, rect] of computeOverviewLayout(overviewBoxes)) {
      overviewRectById.set(id, rect);
    }
  }

  const ideas: Node[] = graph.nodes.map((node) => {
    const height = estimateNodeHeight(node);
    const hidden =
      zoomStage === "overview" && node.cluster_id !== null && activeClusterIds.has(node.cluster_id);
    const overviewRect = zoomStage === "overview" && !hidden ? overviewRectById.get(node.id) : undefined;
    const common = {
      id: node.id,
      position: overviewRect
        ? { x: overviewRect.x, y: overviewRect.y }
        : { x: node.x - NODE_WIDTH / 2, y: node.y - height / 2 },
      width: overviewRect ? OVERVIEW_OUTLIER_WIDTH : NODE_WIDTH,
      zIndex: 2,
      hidden,
      selected: selection?.type === "node" && selection.id === node.id,
    };
    const taskCounts = taskCountsByNode.get(node.id) ?? { todo: 0, done: 0, total: 0 };
    const dimmed = spotlightActive
      ? !activeInsightStepMap.has(node.id)
      : activeTheme !== null && !node.themes.includes(activeTheme);
    const insightStep = activeInsightStepMap.get(node.id) ?? null;
    const pickingOrder = pickingOrderMap.get(node.id) ?? null;
    if (node.kind === "source") {
      return {
        ...common,
        type: "source",
        data: {
          title: node.title,
          body: node.body,
          clusterColor: clusterColor(node.cluster_id),
          pinned: node.pinned,
          highlighted: highlightedIds.includes(node.id),
          themes: node.themes,
          activeTheme,
          onSelectTheme,
          dimmed,
          source: node.source,
          taskCounts,
          zoomStage,
          insightStep,
          pickingOrder,
        },
      };
    }
    return {
      ...common,
      type: "idea",
      data: {
        title: node.title,
        body: node.body,
        clusterColor: clusterColor(node.cluster_id),
        pinned: node.pinned,
        highlighted: highlightedIds.includes(node.id),
        themes: node.themes,
        activeTheme,
        onSelectTheme,
        dimmed,
        sourceLinkCount: linkedSources.get(node.id)?.size ?? 0,
        taskCounts,
        hasResearch: node.research?.status === "ready",
        researching: researchingIds.includes(node.id),
        zoomStage,
        insightStep,
        pickingOrder,
      },
    };
  });

  const frames: Node[] = graph.clusters.flatMap((cluster) => {
    const members = graph.nodes.filter((node) => node.cluster_id === cluster.id);
    if (members.length === 0) return [];
    const frameId = `${FRAME_PREFIX}${cluster.id}`;
    const box = clusterFrameBounds(members);
    const overviewRect = zoomStage === "overview" ? overviewRectById.get(frameId) : undefined;
    const width = overviewRect?.width ?? box.width;
    const height = overviewRect?.height ?? box.height;
    const ideaCount = members.filter((node) => node.kind === "idea").length;
    const sourceCount = members.filter((node) => node.kind === "source").length;
    const researchCount = members.filter((node) => node.research?.status === "ready").length;
    const themeCounts = new Map<string, number>();
    for (const member of members) {
      for (const theme of member.themes) {
        themeCounts.set(theme, (themeCounts.get(theme) ?? 0) + 1);
      }
    }
    const topThemes = [...themeCounts.entries()]
      .sort((first, second) => second[1] - first[1] || first[0].localeCompare(second[0]))
      .slice(0, 3)
      .map(([theme]) => theme);
    const matchingCount =
      activeTheme !== null ? members.filter((node) => node.themes.includes(activeTheme)).length : null;
    const dimmed = spotlightActive
      ? !members.some((member) => activeInsightStepMap.has(member.id))
      : activeTheme !== null && matchingCount === 0;
    const previewTitles = members
      .filter((node) => node.kind === "idea")
      .map((node) => node.title)
      .slice(0, 3);

    const frame: Node = {
      id: frameId,
      type: "clusterFrame",
      position: overviewRect
        ? { x: overviewRect.x, y: overviewRect.y }
        : { x: box.x, y: box.y },
      width,
      height,
      zIndex: zoomStage === "overview" ? 10 : -1,
      draggable: false,
      selectable: true,
      selected: selection?.type === "cluster" && selection.id === cluster.id,
      data: {
        title: cluster.title,
        summary: cluster.summary,
        width,
        height,
        nodeCount: members.length,
        ideaCount,
        sourceCount,
        researchCount,
        topThemes,
        previewTitles,
        accentColor: clusterColor(cluster.id),
        zoomStage,
        dimmed,
        matchingCount,
        onZoomIn: () => onZoomToCluster(cluster.id),
        onInspect: () => onInspectCluster(cluster.id),
      },
    };
    return [frame];
  });

  return [...frames, ...ideas];
}

function buildFlowEdges(
  graph: GraphState,
  rfNodes: Node[],
  selection: Selection | null,
  activeTheme: string | null,
  zoomStage: ZoomStage,
  activeInsight: Insight | null,
  activeInsightStepMap: Map<string, number>,
  wideSpotlight = false,
): Edge[] {
  const graphNodesById = new Map(graph.nodes.map((node) => [node.id, node]));
  const centerMap = new Map<string, { x: number; y: number }>();
  for (const rfNode of rfNodes) {
    if (rfNode.type === "clusterFrame" || rfNode.id.startsWith(FRAME_PREFIX)) {
      const frameData = rfNode.data as { width?: number; height?: number };
      const width = rfNode.measured?.width ?? rfNode.width ?? frameData.width ?? 0;
      const height = rfNode.measured?.height ?? rfNode.height ?? frameData.height ?? 0;
      centerMap.set(rfNode.id, {
        x: rfNode.position.x + width / 2,
        y: rfNode.position.y + height / 2,
      });
      continue;
    }
    const graphNode = graphNodesById.get(rfNode.id);
    const estimatedHeight = graphNode ? estimateNodeHeight(graphNode) : NODE_HEIGHT;
    const width = rfNode.measured?.width ?? rfNode.width ?? NODE_WIDTH;
    const height = rfNode.measured?.height ?? estimatedHeight;
    centerMap.set(rfNode.id, {
      x: rfNode.position.x + width / 2,
      y: rfNode.position.y + height / 2,
    });
  }
  for (const graphNode of graph.nodes) {
    if (!centerMap.has(graphNode.id)) {
      centerMap.set(graphNode.id, { x: graphNode.x, y: graphNode.y });
    }
  }

  const themesById = new Map(graph.nodes.map((node) => [node.id, node.themes]));
  const edgeIsDimmed = (edge: { from_node_id: string; to_node_id: string }): boolean => {
    if (activeInsight !== null) {
      if (!activeInsightStepMap.has(edge.from_node_id) || !activeInsightStepMap.has(edge.to_node_id)) {
        return true;
      }
    }
    if (activeTheme === null) return false;
    const fromMatches = (themesById.get(edge.from_node_id) ?? []).includes(activeTheme);
    const toMatches = (themesById.get(edge.to_node_id) ?? []).includes(activeTheme);
    return !fromMatches || !toMatches;
  };

  if (zoomStage === "overview") {
    const activeClusterIds = activeClusterIdSet(graph);
    const bridges = buildOverviewBridges(graph.nodes, graph.edges, activeClusterIds, FRAME_PREFIX);
    const handleAssignments = assignEdgeHandles(
      bridges.map((bridge) => ({
        id: bridge.id,
        from_node_id: bridge.source,
        to_node_id: bridge.target,
      })),
      centerMap,
    );
    const entityMatchesTheme = (entityId: string): boolean => {
      if (activeTheme === null) return true;
      if (entityId.startsWith(FRAME_PREFIX)) {
        const clusterId = entityId.slice(FRAME_PREFIX.length);
        return graph.nodes.some(
          (node) => node.cluster_id === clusterId && node.themes.includes(activeTheme),
        );
      }
      return (themesById.get(entityId) ?? []).includes(activeTheme);
    };

    return bridges.map((bridge) => {
      const handles = handleAssignments.get(bridge.id);
      const color = RELATION_COLORS[bridge.topRelation] ?? "#8b949e";
      const dimmed =
        activeTheme !== null &&
        (!entityMatchesTheme(bridge.source) || !entityMatchesTheme(bridge.target));
      const strokeWidth = 5 + bridge.maxStrength * 2;
      const strokeOpacity = dimmed
        ? 0.28
        : bridge.maxStrength === 3
          ? 0.9
          : bridge.maxStrength === 2
            ? 0.76
            : 0.58;
      return {
        id: bridge.id,
        source: bridge.source,
        target: bridge.target,
        ...(handles ? { sourceHandle: handles.sourceHandle, targetHandle: handles.targetHandle } : {}),
        ...(dimmed ? { className: "edge-dimmed" } : {}),
        label: `${bridge.count} ${bridge.count === 1 ? "link" : "links"}`,
        style: {
          stroke: color,
          strokeWidth,
          strokeOpacity,
        },
        labelStyle: {
          fill: "#e6edf3",
          fontSize: 32,
          fontWeight: 600,
          letterSpacing: "0.01em",
        },
        labelBgStyle: { fill: "#0d1117", fillOpacity: 0.94 },
        labelBgPadding: [16, 8] as [number, number],
        labelBgBorderRadius: 12,
        interactionWidth: 28,
      };
    });
  }

  const handleAssignments = assignEdgeHandles(graph.edges, centerMap);
  const isScan = zoomStage === "scan";

  const boardEdges: Edge[] = graph.edges.map((edge) => {
    const selected = selection?.type === "edge" && selection.id === edge.id;
    const connectedToSelected =
      selection?.type === "node" &&
      (edge.from_node_id === selection.id || edge.to_node_id === selection.id);
    const active = selected || connectedToSelected;
    const color = RELATION_COLORS[edge.relation] ?? "#8b949e";
    const dimmed = edgeIsDimmed(edge);
    const handles = handleAssignments.get(edge.id);
    const strength = edge.strength ?? 2;
    let strokeWidth: number;
    let strokeOpacity: number;
    let showLabel: boolean;
    let labelStyle: { fill: string; fontSize: number; letterSpacing: string };
    let labelBgStyle: { fill: string; fillOpacity: number };
    if (strength === 3) {
      strokeWidth = selected ? 3.6 : connectedToSelected ? 3.2 : 2.8;
      strokeOpacity = active ? 1 : 0.9;
      showLabel = true;
      labelStyle = {
        fill: active ? "#c9d1d9" : "#8b949e",
        fontSize: isScan ? 12 : 10,
        letterSpacing: "0.02em",
      };
      labelBgStyle = { fill: "#0d1117", fillOpacity: active ? 0.9 : 0.85 };
    } else if (strength === 2) {
      strokeWidth = selected ? 2.4 : connectedToSelected ? 2.0 : 1.5;
      strokeOpacity = active ? 0.95 : 0.56;
      showLabel = true;
      labelStyle = {
        fill: active ? "#c9d1d9" : "#7d8590",
        fontSize: isScan ? 12 : 10,
        letterSpacing: "0.02em",
      };
      labelBgStyle = { fill: "#0d1117", fillOpacity: active ? 0.9 : 0.72 };
    } else {
      strokeWidth = selected ? 2.0 : connectedToSelected ? 1.5 : 1.0;
      strokeOpacity = active ? 0.85 : 0.24;
      showLabel = !isScan && active;
      labelStyle = { fill: "#c9d1d9", fontSize: isScan ? 12 : 10, letterSpacing: "0.02em" };
      labelBgStyle = { fill: "#0d1117", fillOpacity: 0.9 };
    }
    return {
      id: edge.id,
      source: edge.from_node_id,
      target: edge.to_node_id,
      ...(showLabel ? { label: prettyRelation(edge.relation) } : {}),
      selected,
      ...(handles ? { sourceHandle: handles.sourceHandle, targetHandle: handles.targetHandle } : {}),
      ...(dimmed ? { className: "edge-dimmed" } : {}),
      style: {
        stroke: color,
        strokeWidth,
        strokeOpacity,
        ...(strength === 1 ? { strokeDasharray: "4 4" } : {}),
      },
      labelStyle,
      labelBgStyle,
      labelBgPadding: (isScan ? [8, 4] : [6, 3]) as [number, number],
      labelBgBorderRadius: isScan ? 7 : 6,
      interactionWidth: 22,
    };
  });

  if (activeInsight === null) return boardEdges;

  const chain = activeInsight.node_ids.filter((nodeId) => graphNodesById.has(nodeId));
  const trailEdges: Edge[] = [];
  if (chain.length >= 2) {
    const trailInputs = chain.slice(0, -1).map((fromNodeId, index) => ({
      id: `insight-trail:${activeInsight.id}:${index}`,
      from_node_id: fromNodeId,
      to_node_id: chain[index + 1]!,
    }));
    const trailHandles = assignEdgeHandles(trailInputs, centerMap);
    for (let index = 0; index < trailInputs.length; index += 1) {
      const trail = trailInputs[index]!;
      const handles = trailHandles.get(trail.id);
      trailEdges.push({
        id: trail.id,
        source: trail.from_node_id,
        target: trail.to_node_id,
        ...(handles ? { sourceHandle: handles.sourceHandle, targetHandle: handles.targetHandle } : {}),
        selectable: false,
        focusable: false,
        animated: true,
        zIndex: 20,
        className: "insight-trail-edge",
        label: `${index + 1} → ${index + 2}`,
        markerEnd: {
          type: MarkerType.ArrowClosed,
          width: wideSpotlight ? 22 : 18,
          height: wideSpotlight ? 22 : 18,
          color: "#bc8cff",
        },
        style: {
          stroke: "#bc8cff",
          strokeWidth: wideSpotlight ? 6.5 : 3.5,
          strokeDasharray: wideSpotlight ? "14 10" : "7 5",
          strokeOpacity: 0.96,
        },
        labelStyle: { fill: "#f0e6ff", fontSize: wideSpotlight ? 20 : 12, fontWeight: 700 },
        labelBgStyle: { fill: "#1f1633", fillOpacity: 0.94 },
        labelBgPadding: (wideSpotlight ? [12, 6] : [7, 3]) as [number, number],
        labelBgBorderRadius: 999,
      });
    }
  }
  return [...boardEdges, ...trailEdges];
}

function initialChecklistOpen(): boolean {
  const params = new URLSearchParams(window.location.search);
  if (params.get("view") === "tasks") return true;
  try {
    const stored = window.localStorage.getItem("mind.checklistOpen");
    if (stored !== null) return stored === "1";
  } catch {
    // localStorage unavailable; fall back to viewport default.
  }
  return window.innerWidth >= 960;
}

interface BoardProps {
  initialGraph?: GraphState | null;
  authRequired: boolean;
  onSessionExpired: () => void;
  onLogout: () => void;
}

function Board({ initialGraph = null, authRequired, onSessionExpired, onLogout }: BoardProps) {
  const [graph, setGraph] = useState<GraphState | null>(initialGraph);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [highlightedIds, setHighlightedIds] = useState<string[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const [activeTheme, setActiveTheme] = useState<string | null>(null);
  const [insightsOpen, setInsightsOpen] = useState(false);
  const [insightsTab, setInsightsTab] = useState<"insights" | "suggestions">("insights");
  const [discoveringInsights, setDiscoveringInsights] = useState(false);
  const [generatingSuggestions, setGeneratingSuggestions] = useState(false);
  const [activeInsightId, setActiveInsightId] = useState<string | null>(null);
  const [insightPickingMode, setInsightPickingMode] = useState(false);
  const [insightPickedNodeIds, setInsightPickedNodeIds] = useState<string[]>([]);

  const [capturing, setCapturing] = useState(false);
  const [addingNote, setAddingNote] = useState(false);
  const [tidying, setTidying] = useState(false);
  const [organizing, setOrganizing] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState(false);

  const [tweakOpen, setTweakOpen] = useState(false);
  const [tweakSubmitting, setTweakSubmitting] = useState(false);
  const [proposalsOpen, setProposalsOpen] = useState(false);
  const [proposalPulse, setProposalPulse] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const [checklistOpen, setChecklistOpen] = useState<boolean>(initialChecklistOpen);

  const [timelineOpen, setTimelineOpen] = useState(false);
  const [timelineIndex, setTimelineIndex] = useState(0);
  const [timelineDetail, setTimelineDetail] = useState<SnapshotDetailResponse | null>(null);
  const [timelineLoading, setTimelineLoading] = useState(false);

  const [rfNodes, setRfNodes] = useState<Node[]>([]);
  const captureInputRef = useRef<HTMLInputElement | null>(null);
  const previousResearchingIdsRef = useRef<string[]>([]);
  const graphRef = useRef<GraphState | null>(graph);
  graphRef.current = graph;
  const { fitView, fitBounds, setCenter, zoomTo } = useReactFlow();
  const zoomStage = useStore((state) => zoomStageFor(state.transform[2]));

  const reportError = useCallback(
    (error: unknown): void => {
      if (authRequired && error instanceof ApiError && error.status === 401) {
        onSessionExpired();
        return;
      }
      setToast(error instanceof ApiError || error instanceof Error ? error.message : String(error));
    },
    [authRequired, onSessionExpired],
  );

  const toggleTheme = useCallback((theme: string): void => {
    setActiveTheme((current) => (current === theme ? null : theme));
  }, []);

  useEffect(() => {
    if (initialGraph !== null) return;
    let alive = true;
    getGraph()
      .then((loaded) => {
        if (alive) setGraph(loaded);
      })
      .catch((error: unknown) => {
        if (alive) reportError(error);
      });
    return () => {
      alive = false;
    };
  }, [initialGraph, reportError]);

  const researchingIds = useMemo(() => graph?.researching_ids ?? [], [graph]);
  const researchEnabled = graph?.research_enabled ?? false;
  const hasActiveResearch = (graph?.researching_ids?.length ?? 0) > 0;

  useEffect(() => {
    if (!hasActiveResearch || timelineOpen) return;
    let alive = true;
    const timer = window.setInterval(() => {
      getGraph()
        .then((loaded) => {
          if (alive) setGraph(loaded);
        })
        .catch((error: unknown) => {
          if (alive) reportError(error);
        });
    }, 3000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [hasActiveResearch, timelineOpen, reportError]);

  useEffect(() => {
    if (!graph) return;
    const previousIds = previousResearchingIdsRef.current;
    const currentIds = graph.researching_ids ?? [];
    const completedIds = previousIds.filter((id) => !currentIds.includes(id));
    previousResearchingIdsRef.current = currentIds;
    if (completedIds.length === 0) return;

    const messages: string[] = [];
    for (const id of completedIds) {
      const node = graph.nodes.find((item) => item.id === id);
      if (node) {
        const message = researchCompletionToast(node.title, node.research);
        if (message !== null) messages.push(message);
        continue;
      }
      const cluster = graph.clusters.find((item) => item.id === id);
      if (cluster) {
        const message = researchCompletionToast(cluster.title, cluster.research);
        if (message !== null) messages.push(message);
      }
    }
    if (messages.length === 0) return;
    setToast(messages.join(" · "));
  }, [graph]);

  const chronologicalSnapshots = useMemo(() => [...(graph?.snapshots ?? [])].reverse(), [graph?.snapshots]);

  const snapshotGraph = useMemo(() => {
    if (!graph || !timelineDetail) return null;
    return {
      ...graph,
      nodes: timelineDetail.state.nodes,
      clusters: timelineDetail.state.clusters,
      edges: timelineDetail.state.edges,
      proposals: timelineDetail.state.proposals,
      captures: timelineDetail.state.captures,
      tasks: timelineDetail.state.tasks,
      insights: timelineDetail.state.insights ?? [],
      suggestions: timelineDetail.state.suggestions ?? [],
    };
  }, [graph, timelineDetail]);

  const displayGraph = timelineOpen && snapshotGraph ? snapshotGraph : graph;

  const displayGraphRef = useRef<GraphState | null>(displayGraph);
  displayGraphRef.current = displayGraph;

  const activeInsight = useMemo(
    () => displayGraph?.insights.find((item) => item.id === activeInsightId) ?? null,
    [displayGraph, activeInsightId],
  );

  const activeInsightChain = useMemo(() => {
    if (activeInsight === null || displayGraph === null) {
      return [] as Array<{ node: MindNode; step: number }>;
    }
    const nodesById = new Map(displayGraph.nodes.map((node) => [node.id, node] as const));
    const seen = new Set<string>();
    const chain: Array<{ node: MindNode; step: number }> = [];
    for (const nodeId of activeInsight.node_ids) {
      if (seen.has(nodeId)) continue;
      const node = nodesById.get(nodeId);
      if (node === undefined || node.status !== "active") continue;
      seen.add(nodeId);
      chain.push({ node, step: chain.length + 1 });
    }
    return chain;
  }, [activeInsight, displayGraph]);

  const activeInsightStepMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of activeInsightChain) {
      map.set(entry.node.id, entry.step);
    }
    return map;
  }, [activeInsightChain]);

  const pickingOrderMap = useMemo(() => {
    const map = new Map<string, number>();
    if (!insightsOpen || !insightPickingMode) return map;
    insightPickedNodeIds.forEach((nodeId, index) => {
      if (!map.has(nodeId)) map.set(nodeId, index + 1);
    });
    return map;
  }, [insightsOpen, insightPickingMode, insightPickedNodeIds]);

  const effectiveZoomStage: ZoomStage =
    (activeInsight !== null || (insightsOpen && insightPickingMode)) && zoomStage === "overview"
      ? "scan"
      : zoomStage;

  const zoomToCluster = useCallback(
    (clusterId: string): void => {
      const currentGraph = displayGraphRef.current;
      const members = currentGraph?.nodes.filter((node) => node.cluster_id === clusterId) ?? [];
      if (members.length === 0) return;
      const bounds = clusterFrameBounds(members);
      const fitZoom = Math.min(
        (window.innerWidth * 0.88) / Math.max(1, bounds.width),
        (window.innerHeight * 0.78) / Math.max(1, bounds.height),
      );
      if (fitZoom < 0.56) {
        void setCenter(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, {
          zoom: 0.62,
          duration: 420,
        });
        return;
      }
      void fitBounds(bounds, { padding: 0.12, duration: 420 });
    },
    [fitBounds, setCenter],
  );

  const inspectCluster = useCallback(
    (clusterId: string): void => {
      if (timelineOpen) return;
      setSelection({ type: "cluster", id: clusterId });
    },
    [timelineOpen],
  );

  useEffect(() => {
    if (!displayGraph) return;
    setRfNodes(
      buildFlowNodes(
        displayGraph,
        selection,
        highlightedIds,
        activeTheme,
        toggleTheme,
        researchingIds,
        effectiveZoomStage,
        activeInsightStepMap,
        pickingOrderMap,
        zoomToCluster,
        inspectCluster,
      ),
    );
  }, [
    displayGraph,
    selection,
    highlightedIds,
    activeTheme,
    toggleTheme,
    researchingIds,
    effectiveZoomStage,
    activeInsightStepMap,
    pickingOrderMap,
    zoomToCluster,
    inspectCluster,
  ]);

  const flowEdges = useMemo(
    () =>
      displayGraph
        ? buildFlowEdges(
            displayGraph,
            rfNodes,
            selection,
            activeTheme,
            effectiveZoomStage,
            activeInsight,
            activeInsightStepMap,
            zoomStage === "overview",
          )
        : [],
    [
      displayGraph,
      rfNodes,
      selection,
      activeTheme,
      effectiveZoomStage,
      activeInsight,
      activeInsightStepMap,
      zoomStage,
    ],
  );

  useEffect(() => {
    if (!timelineOpen) {
      setTimelineDetail(null);
      setTimelineLoading(false);
      return;
    }
    const snapshot = chronologicalSnapshots[timelineIndex];
    if (!snapshot) {
      setTimelineDetail(null);
      setTimelineLoading(false);
      return;
    }
    let alive = true;
    setTimelineLoading(true);
    getSnapshotDetail(snapshot.id)
      .then((detail) => {
        if (alive) setTimelineDetail(detail);
      })
      .catch((error: unknown) => {
        if (alive) reportError(error);
      })
      .finally(() => {
        if (alive) setTimelineLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [timelineOpen, timelineIndex, chronologicalSnapshots, reportError]);

  const todoCount = useMemo(
    () => (graph ? graph.tasks.filter((task) => task.status === "todo").length : 0),
    [graph],
  );

  const themeCounts = useMemo(() => {
    if (!graph) return [];
    const counts = new Map<string, number>();
    for (const node of graph.nodes) {
      for (const theme of node.themes) counts.set(theme, (counts.get(theme) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([theme, count]) => ({ theme, count }))
      .sort((first, second) => second.count - first.count || first.theme.localeCompare(second.theme));
  }, [graph]);

  // A filter whose theme vanished from the board silently narrows to "All".
  useEffect(() => {
    if (activeTheme !== null && !themeCounts.some((entry) => entry.theme === activeTheme)) setActiveTheme(null);
  }, [activeTheme, themeCounts]);

  useEffect(() => {
    if (highlightedIds.length === 0) return;
    const timer = setTimeout(() => setHighlightedIds([]), 4500);
    return () => clearTimeout(timer);
  }, [highlightedIds]);

  useEffect(() => {
    if (!proposalPulse) return;
    const timer = setTimeout(() => setProposalPulse(false), 5000);
    return () => clearTimeout(timer);
  }, [proposalPulse]);

  useEffect(() => {
    if (toast === null) return;
    const timer = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(timer);
  }, [toast]);

  // Drop a stale selection when its subject disappears (archived node/cluster, deleted edge).
  useEffect(() => {
    if (!graph || !selection) return;
    const alive =
      selection.type === "node"
        ? graph.nodes.some((node) => node.id === selection.id)
        : selection.type === "cluster"
          ? graph.clusters.some((cluster) => cluster.id === selection.id)
          : graph.edges.some((edge) => edge.id === selection.id);
    if (!alive) setSelection(null);
  }, [graph, selection]);

  // Drop a stale spotlight when its insight disappears (dismissed or replaced after restore).
  useEffect(() => {
    if (!graph || activeInsightId === null) return;
    const alive = graph.insights.some((insight) => insight.id === activeInsightId);
    if (!alive) setActiveInsightId(null);
  }, [graph, activeInsightId]);

  useEffect(() => {
    if (!insightsOpen && insightPickingMode) setInsightPickingMode(false);
  }, [insightsOpen, insightPickingMode]);

  const fittedOnce = useRef(false);
  const pendingOverviewFitRef = useRef(false);
  useEffect(() => {
    if (!graph || graph.nodes.length === 0 || rfNodes.length === 0 || fittedOnce.current) return;
    fittedOnce.current = true;
    setTimeout(() => {
      void fitView({ padding: OVERVIEW_FIT_PADDING, duration: 0, maxZoom: 0.48 });
      if (zoomStage !== "overview") {
        setTimeout(() => {
          void fitView({ padding: OVERVIEW_FIT_PADDING, duration: 0, maxZoom: 0.48 });
        }, 80);
      }
    }, 60);
  }, [graph, rfNodes.length, zoomStage, fitView]);

  useEffect(() => {
    if (!pendingOverviewFitRef.current || zoomStage !== "overview" || rfNodes.length === 0) return;
    const timer = setTimeout(() => {
      pendingOverviewFitRef.current = false;
      void fitView({ padding: OVERVIEW_FIT_PADDING, duration: 280, maxZoom: 0.48 });
    }, 60);
    return () => clearTimeout(timer);
  }, [rfNodes, zoomStage, fitView]);

  useEffect(() => {
    function isTextEntry(target: EventTarget | null): boolean {
      if (!(target instanceof HTMLElement)) return false;
      if (target.isContentEditable) return true;
      const tag = target.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    }

    function onKeyDown(event: KeyboardEvent): void {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setListOpen((open) => !open);
        return;
      }
      if (event.key === "/" && !isTextEntry(event.target)) {
        event.preventDefault();
        captureInputRef.current?.focus();
        return;
      }
      if (event.key === "Escape") {
        setSelection(null);
        setProposalsOpen(false);
        setTweakOpen(false);
        setListOpen(false);
        setActiveTheme(null);
        setTimelineOpen(false);
        setActiveInsightId(null);
        setInsightPickingMode(false);
        setInsightsOpen(false);
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  function focusNodes(ids: string[]): void {
    if (ids.length === 0) return;
    setTimeout(() => {
      const nodes = graphRef.current?.nodes ?? [];
      const targets = ids.flatMap((id) => {
        const node = nodes.find((item) => item.id === id);
        return node ? [node] : [];
      });
      if (targets.length === 0) return;
      if (targets.length === 1) {
        const target = targets[0]!;
        void setCenter(target.x, target.y, { zoom: 1.0, duration: 480 });
        return;
      }
      const minLeft = Math.min(...targets.map((node) => node.x - NODE_WIDTH / 2));
      const maxRight = Math.max(...targets.map((node) => node.x + NODE_WIDTH / 2));
      const minTop = Math.min(...targets.map((node) => node.y - estimateNodeHeight(node) / 2));
      const maxBottom = Math.max(...targets.map((node) => node.y + estimateNodeHeight(node) / 2));
      // Keep the box at least one card large so fitBounds stays on a Detail-safe zoom.
      const width = Math.max(maxRight - minLeft, NODE_WIDTH);
      const height = Math.max(maxBottom - minTop, NODE_HEIGHT);
      void fitBounds({ x: minLeft, y: minTop, width, height }, { padding: 0.2, duration: 480 });
    }, 60);
  }

  function handleInsightSelectNode(nodeId: string): void {
    setSelection({ type: "node", id: nodeId });
    focusNodes([nodeId]);
  }

  function handleSpotlightInsight(id: string | null): void {
    setActiveInsightId(id);
    if (id === null) return;
    setActiveTheme(null);
    // Wait a tick so ReactFlow renders un-hidden cards before fitting bounds (e.g. coming from overview).
    setTimeout(() => {
      const currentGraph = displayGraphRef.current;
      if (currentGraph === null) return;
      const insight = currentGraph.insights.find((item) => item.id === id);
      if (insight === undefined) return;
      const activeIds = insight.node_ids.filter((nodeId) =>
        currentGraph.nodes.some((node) => node.id === nodeId && node.status === "active"),
      );
      if (activeIds.length > 0) focusNodes(activeIds);
    }, 60);
  }

  async function handleDiscoverInsights(): Promise<void> {
    if (discoveringInsights) return;
    setDiscoveringInsights(true);
    try {
      const result = await discoverInsights();
      setGraph(result.graph);
      setInsightsOpen(true);
      const createdCount = result.created.length;
      const summary = result.summary.trim();
      const dedupeNote =
        result.skipped_duplicates > 0
          ? ` (${result.skipped_duplicates} duplicate${result.skipped_duplicates === 1 ? "" : "s"} skipped)`
          : "";
      setToast(
        createdCount > 0
          ? `${summary.length > 0 ? summary : "Found insights"} — ${createdCount} new suggested ${
              createdCount === 1 ? "insight" : "insights"
            }${dedupeNote}`
          : `${summary.length > 0 ? summary : "No new insights found"}${dedupeNote}`,
      );
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setDiscoveringInsights(false);
    }
  }

  async function handleDraftInsight(
    nodeIds: string[],
  ): Promise<{ title: string; narrative: string; hypothesis: string; node_ids: string[] } | null> {
    try {
      const result = await draftInsight(nodeIds);
      return result.draft;
    } catch (error: unknown) {
      reportError(error);
      return null;
    }
  }

  async function handleCreateInsight(input: NewInsightInput): Promise<Insight | null> {
    try {
      const result = await createInsight(input);
      setGraph(result.graph);
      setToast("Insight saved");
      return result.insight;
    } catch (error: unknown) {
      reportError(error);
      return null;
    }
  }

  async function handleUpdateInsight(id: string, patch: InsightPatch): Promise<boolean> {
    try {
      const result = await updateInsight(id, patch);
      setGraph(result.graph);
      setToast(patch.status === "saved" ? "Insight saved" : "Insight updated");
      return true;
    } catch (error: unknown) {
      reportError(error);
      return false;
    }
  }

  async function handleDismissInsight(id: string): Promise<void> {
    try {
      const result = await dismissInsight(id);
      setGraph(result.graph);
      setActiveInsightId((current) => (current === id ? null : current));
      setToast("Insight dismissed");
    } catch (error: unknown) {
      reportError(error);
    }
  }

  async function handlePromoteInsight(id: string): Promise<void> {
    try {
      const result = await promoteInsight(id);
      setGraph(result.graph);
      setHighlightedIds([result.node.id]);
      setToast(result.reused ? "Opened existing bridging card" : "Created bridging card from hypothesis");
      focusNodes([result.node.id]);
    } catch (error: unknown) {
      reportError(error);
    }
  }

  async function handleGenerateSuggestions(insightId?: string): Promise<void> {
    if (generatingSuggestions) return;
    setGeneratingSuggestions(true);
    try {
      const result = await generateSuggestions(
        insightId !== undefined ? { insight_id: insightId } : undefined,
      );
      setGraph(result.graph);
      setInsightsOpen(true);
      setInsightsTab("suggestions");
      const createdCount = result.created.length;
      const summary = result.summary.trim();
      const dedupeNote =
        result.skipped_duplicates > 0
          ? ` (${result.skipped_duplicates} duplicate${result.skipped_duplicates === 1 ? "" : "s"} skipped)`
          : "";
      setToast(
        `${summary.length > 0 ? summary : "Generated suggestions"} — ${createdCount} new ${
          createdCount === 1 ? "suggestion" : "suggestions"
        }${dedupeNote}`,
      );
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setGeneratingSuggestions(false);
    }
  }

  async function handleRespondSuggestion(
    id: string,
    status: "accepted" | "rejected",
    reason: string,
  ): Promise<boolean> {
    try {
      const result = await respondToSuggestion(id, {
        status,
        decision_reason: reason.trim(),
      });
      setGraph(result.graph);
      setToast(
        result.suggestion.status === "accepted"
          ? "Suggestion accepted — reason recorded"
          : "Suggestion rejected — reason recorded",
      );
      return true;
    } catch (error: unknown) {
      reportError(error);
      return false;
    }
  }

  async function handleUpdateSuggestionReason(id: string, reason: string): Promise<boolean> {
    try {
      const result = await updateSuggestion(id, { decision_reason: reason.trim() });
      setGraph(result.graph);
      setToast("Suggestion reason updated");
      return true;
    } catch (error: unknown) {
      reportError(error);
      return false;
    }
  }

  async function handlePromoteSuggestion(id: string): Promise<void> {
    try {
      const result = await promoteSuggestion(id);
      setGraph(result.graph);
      setHighlightedIds([result.node.id]);
      setToast(result.reused ? "Opened existing suggestion card" : "Created card from suggestion");
      focusNodes([result.node.id]);
    } catch (error: unknown) {
      reportError(error);
    }
  }

  async function handleDeleteSuggestion(id: string): Promise<void> {
    try {
      const result = await deleteSuggestion(id);
      setGraph(result.graph);
      setToast("Suggestion deleted");
    } catch (error: unknown) {
      reportError(error);
    }
  }

  async function handleCapture(text: string): Promise<void> {
    setCapturing(true);
    try {
      const result = await captureThought({ text, source: "web" });
      setGraph(result.graph);
      const newIds = result.nodes.map((node) => node.id);
      setHighlightedIds(newIds);
      const nodeWord = result.nodes.length === 1 ? "node" : "nodes";
      const linkWord = result.edges.length === 1 ? "link" : "links";
      const isSource = result.nodes.some((node) => node.kind === "source");
      setToast(
        isSource
          ? result.fallback
            ? "Saved source (LLM fallback)"
            : "Saved source"
          : result.fallback
            ? "Saved raw note (LLM fallback)"
            : `Added ${result.nodes.length} ${nodeWord}, ${result.edges.length} ${linkWord}`,
      );
      if (result.proposals.length > 0) setProposalPulse(true);
      focusNodes(newIds);
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setCapturing(false);
    }
  }

  async function handleUploadMedia(file: File, attachToNodeId?: string): Promise<void> {
    if (timelineOpen) {
      setToast("Exit timeline to edit the board");
      return;
    }
    setUploading(true);
    try {
      const result = await uploadMedia({
        file,
        ...(attachToNodeId !== undefined ? { attach_to_node_id: attachToNodeId } : {}),
      });
      setGraph(result.graph);
      setHighlightedIds([result.node.id]);
      setToast(
        attachToNodeId !== undefined
          ? result.fallback
            ? "Attached file (LLM fallback)"
            : "File attached"
          : result.fallback
            ? "Uploaded file (LLM fallback)"
            : "File uploaded",
      );
      focusNodes([result.node.id]);
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setUploading(false);
    }
  }

  async function handleAddNote(): Promise<void> {
    setAddingNote(true);
    try {
      const result = await createNode({ title: "Untitled note", body: "Edit to add details." });
      setGraph(result.graph);
      setHighlightedIds([result.node.id]);
      setToast("Note added");
      focusNodes([result.node.id]);
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setAddingNote(false);
    }
  }

  async function handleTidy(): Promise<void> {
    if (!graph) return;
    const nodesWithHeight = graph.nodes.map((node) => ({
      id: node.id,
      x: node.x,
      y: node.y,
      pinned: node.pinned,
      cluster_id: node.cluster_id,
      height: estimateNodeHeight(node),
    }));
    const positions: LayoutResult[] = computeTidyLayout(nodesWithHeight, graph.edges, graph.clusters);
    if (positions.length === 0) {
      setToast("Nothing to tidy — every idea is pinned");
      return;
    }
    setTidying(true);
    try {
      const result = await updatePositions(positions);
      setGraph(result.graph);
      setToast(`Tidied ${positions.length} ${positions.length === 1 ? "idea" : "ideas"}`);
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setTidying(false);
    }
  }

  async function handleOrganize(): Promise<void> {
    setOrganizing(true);
    try {
      const result = await organizeBoard();
      setGraph(result.graph);
      const clusterWord = result.created_clusters === 1 ? "cluster" : "clusters";
      setToast(
        result.created_clusters > 0
          ? `Found themes: ${result.created_clusters} new ${clusterWord}, ${result.assigned_count} ideas grouped`
          : result.summary,
      );
      if (result.proposals.length > 0) setProposalPulse(true);
      setTimeout(() => {
        void fitView({ padding: 0.25, duration: 800 });
      }, 80);
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setOrganizing(false);
    }
  }

  async function handleTweak(instruction: string): Promise<void> {
    setTweakSubmitting(true);
    try {
      const result = await applyTweak(instruction);
      setGraph(result.graph);
      setTweakOpen(false);
      setToast(result.summary.length > 0 ? result.summary : `Applied ${result.applied_count} change(s)`);
      if (result.proposals.length > 0) setProposalPulse(true);
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setTweakSubmitting(false);
    }
  }

  async function handleApproveProposal(id: string, title?: string): Promise<void> {
    setBusy(true);
    try {
      const result = await approveProposal(id, title);
      setGraph(result.graph);
      setToast("Proposal approved — snapshot saved");
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  async function handleRejectProposal(id: string): Promise<void> {
    setBusy(true);
    try {
      await rejectProposal(id);
      setGraph(await getGraph());
      setToast("Proposal rejected");
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  async function handleRestoreSnapshot(id: string): Promise<void> {
    setBusy(true);
    try {
      const result = await restoreSnapshot(id);
      setGraph(result.graph);
      setSelection(null);
      setTimelineOpen(false);
      setToast(result.snapshot.summary);
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  function handleToggleTimeline(): void {
    if (chronologicalSnapshots.length === 0) return;
    if (timelineOpen) {
      setTimelineOpen(false);
      return;
    }
    setTimelineIndex(chronologicalSnapshots.length - 1);
    setSelection(null);
    setActiveTheme(null);
    setTimelineOpen(true);
  }

  function handleSelectTimelineIndex(nextIndex: number): void {
    if (nextIndex < 0 || nextIndex >= chronologicalSnapshots.length) return;
    setTimelineIndex(nextIndex);
  }

  function handleUndo(): void {
    if (!graph || graph.snapshots.length < 2) return;
    const previous = graph.snapshots[1];
    if (!previous) return;
    void handleRestoreSnapshot(previous.id);
  }

  async function handleAttachSource(nodeId: string, url: string): Promise<void> {
    setBusy(true);
    try {
      const result = await addSource({ url, attach_to_node_id: nodeId });
      setGraph(result.graph);
      setHighlightedIds([result.node.id]);
      setToast(
        result.reused
          ? "Attached existing source"
          : result.fallback
            ? "Saved source (LLM fallback)"
            : "Source attached",
      );
      focusNodes([result.node.id]);
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  function handleListSelect(nodeId: string): void {
    setListOpen(false);
    setSelection({ type: "node", id: nodeId });
    focusNodes([nodeId]);
  }

  function handleToggleChecklist(): void {
    setChecklistOpen((open) => {
      const next = !open;
      try {
        window.localStorage.setItem("mind.checklistOpen", next ? "1" : "0");
      } catch {
        // Persistence is best-effort.
      }
      return next;
    });
  }

  function handleCloseChecklist(): void {
    setChecklistOpen(false);
    try {
      window.localStorage.setItem("mind.checklistOpen", "0");
    } catch {
      // Persistence is best-effort.
    }
  }

  function handleChecklistSelectNode(nodeId: string): void {
    setSelection({ type: "node", id: nodeId });
    focusNodes([nodeId]);
    if (window.innerWidth < 960) handleCloseChecklist();
  }

  function handleInspectorSelect(nextSelection: Selection): void {
    setSelection(nextSelection);
    if (nextSelection.type === "node") focusNodes([nextSelection.id]);
  }

  async function handleSaveNode(id: string, patch: NodePatch): Promise<void> {
    setBusy(true);
    try {
      const result = await updateNode(id, patch);
      setGraph(result.graph);
      setToast(
        patch.source_read !== undefined
          ? patch.source_read
            ? "Marked as read"
            : "Marked unread"
          : "Idea saved",
      );
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleSourceRead(id: string, read: boolean): Promise<void> {
    try {
      const result = await updateNode(id, { source_read: read });
      setGraph(result.graph);
      setToast(read ? "Marked as read" : "Marked unread");
    } catch (error: unknown) {
      reportError(error);
    }
  }

  async function handleResearchNode(id: string): Promise<void> {
    try {
      const result = await researchNode(id);
      setGraph(result.graph);
      const title =
        result.graph.nodes.find((item) => item.id === id)?.title ??
        graph?.nodes.find((item) => item.id === id)?.title ??
        "idea";
      setToast(`Researching "${title}"…`);
    } catch (error: unknown) {
      reportError(error);
    }
  }

  async function handleDismissNodeResearch(id: string, removeSources: boolean): Promise<void> {
    setBusy(true);
    try {
      const result = await dismissNodeResearch(id, removeSources);
      setGraph(result.graph);
      const removedSources = result.archived_source_ids.length;
      setToast(
        removeSources && removedSources > 0
          ? `Removed research brief and ${removedSources} ${removedSources === 1 ? "source" : "sources"}`
          : "Removed research brief",
      );
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  async function handleResearchCluster(id: string): Promise<void> {
    try {
      const result = await researchCluster(id);
      setGraph(result.graph);
      const title =
        result.graph.clusters.find((item) => item.id === id)?.title ??
        graph?.clusters.find((item) => item.id === id)?.title ??
        "cluster";
      setToast(`Researching "${title}"…`);
    } catch (error: unknown) {
      reportError(error);
    }
  }

  async function handleDismissClusterResearch(id: string, removeSources: boolean): Promise<void> {
    setBusy(true);
    try {
      const result = await dismissClusterResearch(id, removeSources);
      setGraph(result.graph);
      const removedSources = result.archived_source_ids.length;
      setToast(
        removeSources && removedSources > 0
          ? `Removed research brief and ${removedSources} ${removedSources === 1 ? "source" : "sources"}`
          : "Removed research brief",
      );
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateTask(input: NewTaskInput): Promise<void> {
    try {
      const result = await createTask(input);
      setGraph(result.graph);
      setToast("Task added");
    } catch (error: unknown) {
      reportError(error);
    }
  }

  async function handleUpdateTask(id: string, patch: TaskPatch): Promise<void> {
    try {
      const result = await updateTask(id, patch);
      setGraph(result.graph);
      setToast(
        patch.status === "done"
          ? "Task completed"
          : patch.status === "todo"
            ? "Task reopened"
            : patch.status === "deleted"
              ? "Task deleted"
              : "Task updated",
      );
    } catch (error: unknown) {
      reportError(error);
    }
  }

  async function handleDeleteTask(id: string): Promise<void> {
    try {
      const result = await deleteTask(id);
      setGraph(result.graph);
      setToast("Task deleted");
    } catch (error: unknown) {
      reportError(error);
    }
  }

  async function handleArchiveNode(id: string): Promise<void> {
    setBusy(true);
    try {
      const result = await archiveNode(id);
      setGraph(result.graph);
      setSelection(null);
      setToast("Idea archived");
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteEdge(id: string): Promise<void> {
    setBusy(true);
    try {
      const result = await deleteEdge(id);
      setGraph(result.graph);
      setSelection(null);
      setToast("Link deleted");
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  async function handleUpdateEdge(id: string, patch: { strength?: EdgeStrength }): Promise<void> {
    try {
      const result = await updateEdge(id, patch);
      setGraph(result.graph);
      setToast(patch.strength !== undefined ? "Link strength updated" : "Link updated");
    } catch (error: unknown) {
      reportError(error);
    }
  }

  async function handleSaveCluster(id: string, patch: { title?: string; summary?: string }): Promise<void> {
    setBusy(true);
    try {
      const result = await updateCluster(id, patch);
      setGraph(result.graph);
      setToast("Cluster saved");
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  async function handleArchiveCluster(id: string): Promise<void> {
    setBusy(true);
    try {
      const result = await archiveCluster(id);
      setGraph(result.graph);
      setSelection(null);
      setToast("Cluster archived");
    } catch (error: unknown) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  function handleNodesChange(changes: NodeChange<Node>[]): void {
    if (timelineOpen) return;
    setRfNodes((current) => applyNodeChanges(changes, current));
  }

  function handleNodeClick(_event: ReactMouseEvent, node: Node): void {
    if (timelineOpen) return;
    if (insightsOpen && insightPickingMode && node.type !== "clusterFrame") {
      setInsightPickedNodeIds((current) =>
        current.includes(node.id) ? current.filter((id) => id !== node.id) : [...current, node.id],
      );
      return;
    }
    if (node.type === "clusterFrame" && node.id.startsWith(FRAME_PREFIX)) {
      const clusterId = node.id.slice(FRAME_PREFIX.length);
      if (zoomStage === "overview") {
        zoomToCluster(clusterId);
        return;
      }
      inspectCluster(clusterId);
      return;
    }
    setSelection({ type: "node", id: node.id });
  }

  function handleZoomStageSelect(stage: ZoomStage): void {
    if (stage === "overview") {
      const alreadyOverview = zoomStage === "overview";
      void fitView({ padding: OVERVIEW_FIT_PADDING, duration: 360, maxZoom: 0.48 });
      if (!alreadyOverview) {
        pendingOverviewFitRef.current = true;
        setTimeout(() => {
          void fitView({ padding: OVERVIEW_FIT_PADDING, duration: 280, maxZoom: 0.48 });
        }, 60);
      }
    } else if (stage === "scan") {
      pendingOverviewFitRef.current = false;
      void zoomTo(0.68, { duration: 320 });
    } else {
      pendingOverviewFitRef.current = false;
      void zoomTo(1.0, { duration: 320 });
    }
  }

  function handleNodeDragStop(_event: MouseEvent | TouchEvent, node: Node): void {
    if (timelineOpen || node.type === "clusterFrame") return;
    const matchingNode = graph?.nodes.find((item) => item.id === node.id);
    const height = matchingNode ? estimateNodeHeight(matchingNode) : NODE_HEIGHT;
    const centerX = round2(node.position.x + NODE_WIDTH / 2);
    const centerY = round2(node.position.y + height / 2);
    updateNode(node.id, { x: centerX, y: centerY, pinned: true })
      .then((result) => setGraph(result.graph))
      .catch(reportError);
  }

  function handleConnect(connection: { source: string; target: string }): void {
    if (timelineOpen) return;
    if (connection.source === connection.target) {
      setToast("A link needs two different ideas");
      return;
    }
    createEdge({ from_node_id: connection.source, to_node_id: connection.target, relation: "manual" })
      .then((result) => {
        setGraph(result.graph);
        setToast("Link created");
      })
      .catch(reportError);
  }

  if (!graph) {
    return <div className="loading-screen">Loading board…</div>;
  }

  const shownGraph = displayGraph ?? graph;
  const insightCount = graph.insights.filter(
    (insight) => insight.status === "saved" || insight.status === "suggested",
  ).length;
  const suggestedInsightCount = graph.insights.filter((insight) => insight.status === "suggested").length;
  const pendingSuggestionCount = graph.suggestions.filter(
    (suggestion) => suggestion.status === "pending",
  ).length;
  const singularResearchingTitle =
    researchingIds.length === 1
      ? graph.nodes.find((item) => item.id === researchingIds[0])?.title ??
        graph.clusters.find((item) => item.id === researchingIds[0])?.title ??
        "idea"
      : null;
  const timelineCounts = timelineDetail
    ? {
        nodes: timelineDetail.state.nodes.length,
        clusters: timelineDetail.state.clusters.length,
        tasks: timelineDetail.state.tasks.length,
      }
    : null;

  return (
    <div className="app-shell">
      <TopBar
        captureInputRef={captureInputRef}
        capturing={capturing}
        onCapture={(text) => void handleCapture(text)}
        addingNote={addingNote}
        onAddNote={() => void handleAddNote()}
        tidying={tidying}
        onTidy={() => void handleTidy()}
        organizing={organizing}
        onOrganize={() => void handleOrganize()}
        themes={themeCounts}
        activeTheme={activeTheme}
        onSelectTheme={setActiveTheme}
        tweakOpen={tweakOpen}
        tweakSubmitting={tweakSubmitting}
        onToggleTweak={() => setTweakOpen((open) => !open)}
        onTweak={(instruction) => void handleTweak(instruction)}
        proposalCount={graph.proposals.length}
        proposalPulse={proposalPulse}
        onOpenProposals={() => setProposalsOpen(true)}
        listOpen={listOpen}
        onToggleList={() => setListOpen((open) => !open)}
        insightsOpen={insightsOpen}
        onToggleInsights={() => setInsightsOpen((open) => !open)}
        insightCount={insightCount}
        suggestedInsightCount={suggestedInsightCount}
        pendingSuggestionCount={pendingSuggestionCount}
        checklistOpen={checklistOpen}
        onToggleChecklist={handleToggleChecklist}
        todoCount={todoCount}
        uploading={uploading}
        onUploadFile={(file) => void handleUploadMedia(file)}
        snapshots={graph.snapshots}
        onUndo={handleUndo}
        onRestoreSnapshot={(id) => void handleRestoreSnapshot(id)}
        timelineOpen={timelineOpen}
        onToggleTimeline={handleToggleTimeline}
        authRequired={authRequired}
        onLogout={onLogout}
      />

      <div
        className={`workspace${checklistOpen ? " has-checklist" : ""}${
          insightsOpen && !timelineOpen ? " has-insights" : ""
        }`}
      >
        {checklistOpen ? (
          <ChecklistPanel
            graph={graph}
            selectedNode={
              selection?.type === "node" ? graph.nodes.find((node) => node.id === selection.id) ?? null : null
            }
            onSelectNode={handleChecklistSelectNode}
            onClose={handleCloseChecklist}
            onCreateTask={handleCreateTask}
            onUpdateTask={handleUpdateTask}
            onDeleteTask={handleDeleteTask}
          />
        ) : null}

        <main
          className={`board${dragOver ? " is-drag-over" : ""}`}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes("Files")) return;
            event.preventDefault();
            if (!timelineOpen) setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragOver(false);
            if (timelineOpen) {
              setToast("Exit timeline to edit the board");
              return;
            }
            const file = event.dataTransfer.files?.[0];
            if (file) void handleUploadMedia(file);
          }}
        >
          <ReactFlow
            nodes={rfNodes}
            edges={flowEdges}
            nodeTypes={NODE_TYPES}
            onNodesChange={handleNodesChange}
            onNodeClick={handleNodeClick}
            onNodeDragStop={handleNodeDragStop}
            onEdgeClick={(_event, edge) => {
              if (edge.id.startsWith("insight-trail:")) return;
              if (!timelineOpen && zoomStage !== "overview") setSelection({ type: "edge", id: edge.id });
            }}
            onPaneClick={() => {
              if (!timelineOpen) setSelection(null);
            }}
            onConnect={handleConnect}
            connectionMode={ConnectionMode.Loose}
            minZoom={0.15}
            maxZoom={1.6}
            nodesDraggable={!timelineOpen}
            nodesConnectable={!timelineOpen}
            elementsSelectable={!timelineOpen}
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={28} size={1.4} color="#1b2431" />
            <Controls showInteractive={false} className="board-controls" />
          </ReactFlow>

          {activeInsight !== null && !timelineOpen ? (
            <div
              className={`insight-spotlight-banner${insightsOpen ? " is-compact" : ""}`}
              role="region"
              aria-label="Insight spotlight"
            >
              <div className="insight-spotlight-header">
                <div className="insight-spotlight-heading">
                  <span className="insight-spotlight-kicker">
                    <Lightbulb size={12} aria-hidden />
                    <span>INSIGHT SPOTLIGHT</span>
                  </span>
                  {activeInsight.title.trim().length > 0 ? (
                    <span className="insight-spotlight-title">{activeInsight.title}</span>
                  ) : insightsOpen ? (
                    <span className="insight-spotlight-title">{activeInsight.narrative}</span>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="insight-spotlight-exit"
                  onClick={() => handleSpotlightInsight(null)}
                  aria-label="Exit spotlight"
                  title="Exit spotlight"
                >
                  <X size={14} aria-hidden />
                  <span className="insight-spotlight-exit-label">Exit spotlight</span>
                </button>
              </div>
              {!insightsOpen ? (
                <>
                  <p className="insight-spotlight-narrative">{activeInsight.narrative}</p>
                  {activeInsight.hypothesis.trim().length > 0 ? (
                    <div className="insight-spotlight-hypothesis">
                      <HelpCircle size={13} className="insight-spotlight-hypothesis-icon" aria-hidden />
                      <span className="insight-spotlight-hypothesis-text">{activeInsight.hypothesis.trim()}</span>
                    </div>
                  ) : null}
                  {activeInsightChain.length > 0 ? (
                    <div className="insight-spotlight-steps">
                      {activeInsightChain.map((entry) => (
                        <button
                          key={entry.node.id}
                          type="button"
                          className="insight-step-chip insight-spotlight-step"
                          onClick={() => handleInsightSelectNode(entry.node.id)}
                          title={`Select ${entry.node.title} on the canvas`}
                        >
                          <span className="insight-step-num">{entry.step}</span>
                          <span className="insight-step-chip-title">{entry.node.title}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}

          {timelineOpen ? (
            <div className="timeline-readonly-pill" role="status">
              Viewing historical snapshot — read-only
            </div>
          ) : null}

          {researchingIds.length > 0 ? (
            <div className="research-status-pill" role="status">
              <Loader2 size={13} className="spin" aria-hidden />
              <span>
                {researchingIds.length === 1
                  ? `Researching ${singularResearchingTitle ?? "idea"}…`
                  : `Researching ${researchingIds.length} items…`}
              </span>
            </div>
          ) : null}

          {shownGraph.nodes.length === 0 ? (
            <div className="empty-state">
              <p className="empty-title">Nothing here yet.</p>
              <p className="empty-hint">
                Type a thought or paste a URL in the bar above and press <kbd>Enter</kbd>. Press <kbd>/</kbd> anywhere
                to jump back to capture, or <kbd>Ctrl</kbd>+<kbd>K</kbd> to search.
              </p>
            </div>
          ) : null}

          {!timelineOpen && shownGraph.nodes.length > 0 ? (
            <div className="zoom-stage-pill" role="group" aria-label="Zoom stage">
              <button
                type="button"
                className={`zoom-stage-button${zoomStage === "overview" ? " is-active" : ""}`}
                aria-pressed={zoomStage === "overview"}
                onClick={() => handleZoomStageSelect("overview")}
              >
                Overview
              </button>
              <button
                type="button"
                className={`zoom-stage-button${zoomStage === "scan" ? " is-active" : ""}`}
                aria-pressed={zoomStage === "scan"}
                onClick={() => handleZoomStageSelect("scan")}
              >
                Scan
              </button>
              <button
                type="button"
                className={`zoom-stage-button${zoomStage === "detail" ? " is-active" : ""}`}
                aria-pressed={zoomStage === "detail"}
                onClick={() => handleZoomStageSelect("detail")}
              >
                Detail
              </button>
            </div>
          ) : null}

          {toast !== null ? (
            <div className="toast" role="status">
              {toast}
            </div>
          ) : null}

          {timelineOpen ? (
            <TimelineBar
              snapshots={chronologicalSnapshots}
              index={timelineIndex}
              detailCounts={timelineCounts}
              loading={timelineLoading}
              restoring={busy}
              onSelectIndex={handleSelectTimelineIndex}
              onPrev={() => handleSelectTimelineIndex(timelineIndex - 1)}
              onNext={() => handleSelectTimelineIndex(timelineIndex + 1)}
              onRestore={(id) => void handleRestoreSnapshot(id)}
              onExit={() => setTimelineOpen(false)}
            />
          ) : null}
        </main>

        {insightsOpen && !timelineOpen ? (
          <InsightsDrawer
            graph={graph}
            activeTab={insightsTab}
            onTabChange={setInsightsTab}
            activeInsightId={activeInsightId}
            discovering={discoveringInsights}
            generatingSuggestions={generatingSuggestions}
            busy={busy}
            pickingMode={insightPickingMode}
            pickedNodeIds={insightPickedNodeIds}
            onClose={() => setInsightsOpen(false)}
            onDiscover={handleDiscoverInsights}
            onDraft={handleDraftInsight}
            onCreate={handleCreateInsight}
            onUpdate={handleUpdateInsight}
            onDismiss={handleDismissInsight}
            onPromote={handlePromoteInsight}
            onGenerateSuggestions={handleGenerateSuggestions}
            onRespondSuggestion={handleRespondSuggestion}
            onUpdateSuggestionReason={handleUpdateSuggestionReason}
            onPromoteSuggestion={handlePromoteSuggestion}
            onDeleteSuggestion={handleDeleteSuggestion}
            onSpotlight={handleSpotlightInsight}
            onSelectNode={handleInsightSelectNode}
            onPickingModeChange={setInsightPickingMode}
            onPickedNodeIdsChange={setInsightPickedNodeIds}
          />
        ) : null}
      </div>

      <InspectorDrawer
        selection={selection}
        graph={graph}
        busy={busy}
        researchEnabled={researchEnabled}
        researchingIds={researchingIds}
        onClose={() => setSelection(null)}
        onSelect={handleInspectorSelect}
        onSaveNode={(id, patch) => void handleSaveNode(id, patch)}
        onAttachSource={handleAttachSource}
        onUploadFile={(nodeId, file) => handleUploadMedia(file, nodeId)}
        onArchiveNode={(id) => void handleArchiveNode(id)}
        onDeleteEdge={(id) => void handleDeleteEdge(id)}
        onUpdateEdge={(id, patch) => void handleUpdateEdge(id, patch)}
        onSaveCluster={(id, patch) => void handleSaveCluster(id, patch)}
        onArchiveCluster={(id) => void handleArchiveCluster(id)}
        onCreateTask={handleCreateTask}
        onUpdateTask={handleUpdateTask}
        onDeleteTask={handleDeleteTask}
        onResearchNode={handleResearchNode}
        onDismissNodeResearch={handleDismissNodeResearch}
        onResearchCluster={handleResearchCluster}
        onDismissClusterResearch={handleDismissClusterResearch}
      />

      <ListDrawer
        open={listOpen}
        graph={graph}
        onClose={() => setListOpen(false)}
        onSelectNode={handleListSelect}
        onToggleSourceRead={handleToggleSourceRead}
      />

      <ProposalDrawer
        open={proposalsOpen}
        proposals={graph.proposals}
        graph={graph}
        busy={busy}
        onClose={() => setProposalsOpen(false)}
        onApprove={(id, title) => void handleApproveProposal(id, title)}
        onReject={(id) => void handleRejectProposal(id)}
      />
    </div>
  );
}

type AppPhase = "checking" | "login" | "board" | "error";

export default function App() {
  const [phase, setPhase] = useState<AppPhase>("checking");
  const [authRequired, setAuthRequired] = useState(false);
  const [initialGraph, setInitialGraph] = useState<GraphState | null>(null);
  const [startupError, setStartupError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    getAuthStatus()
      .then((status) => {
        if (!alive) return;
        setAuthRequired(status.auth_required);
        setPhase(status.auth_required && !status.authenticated ? "login" : "board");
      })
      .catch((error: unknown) => {
        if (!alive) return;
        setStartupError(error instanceof Error ? error.message : "Could not load mind.");
        setPhase("error");
      });
    return () => {
      alive = false;
    };
  }, []);

  const handleAuthSuccess = useCallback(async (): Promise<void> => {
    try {
      const loaded = await getGraph();
      setInitialGraph(loaded);
      setPhase("board");
    } catch (error: unknown) {
      if (error instanceof ApiError && error.status === 401) {
        setPhase("login");
        return;
      }
      setStartupError(error instanceof Error ? error.message : String(error));
      setPhase("error");
    }
  }, []);

  const handleSessionExpired = useCallback(() => {
    setInitialGraph(null);
    setPhase("login");
  }, []);

  const handleLogout = useCallback(async (): Promise<void> => {
    try {
      await logout();
    } catch {
      // Cookie clearing is best-effort; always return to the login gate.
    }
    setInitialGraph(null);
    setPhase("login");
  }, []);

  if (phase === "checking") return <div className="loading-screen">Loading…</div>;
  if (phase === "error") return <div className="loading-screen">{startupError ?? "Could not load mind."}</div>;
  if (phase === "login") return <LoginScreen onSuccess={handleAuthSuccess} />;

  return (
    <ReactFlowProvider>
      <Board
        initialGraph={initialGraph}
        authRequired={authRequired}
        onSessionExpired={handleSessionExpired}
        onLogout={() => void handleLogout()}
      />
    </ReactFlowProvider>
  );
}
