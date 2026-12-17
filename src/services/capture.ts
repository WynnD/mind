import type { MindStore } from "../db/store";
import type { Capture, Edge, GraphState, MindNode, Proposal, SourceMeta } from "../db/types";
import { normalizeThemes } from "../db/store";
import type { LlmClient } from "../llm/client";
import { CAPTURE_SYSTEM_PROMPT, ORGANIZE_SYSTEM_PROMPT, TWEAK_SYSTEM_PROMPT } from "../llm/prompts";
import { CaptureAnalysisSchema, OrganizeAnalysisSchema, TweakAnalysisSchema } from "../llm/schema";
import { autoPullUnpinned } from "./layout";
import { saveUploadedMedia } from "./media";
import { extractUrlFromInput, fetchUrlPreview, normalizeUrl } from "./url-preview";

const MIN_NODE_DISTANCE = 180;
const PLACEMENT_OFFSET = { x: 280, y: 40 } as const;

export interface PlacementNode {
  id: string;
  x: number;
  y: number;
  cluster_id: string | null;
}

export interface PlacementHint {
  near_node_id?: string | null;
  cluster_id?: string | null;
}

export interface IngestResult {
  capture: Capture;
  nodes: MindNode[];
  edges: Edge[];
  proposals: Proposal[];
  fallback: boolean;
}

export interface SourceIngestResult {
  capture?: Capture;
  node: MindNode;
  edges: Edge[];
  proposals: Proposal[];
  reused: boolean;
  fallback: boolean;
}

export interface SourceIngestInput {
  url: string;
  note?: string;
  attach_to_node_id?: string;
  source?: "web" | "phone" | "watch";
}

export interface MediaIngestInput {
  file: File;
  note?: string;
  attach_to_node_id?: string;
  mediaDir: string;
  backupDir?: string;
}

export interface MediaIngestResult {
  capture: Capture;
  node: MindNode;
  edges: Edge[];
  proposals: Proposal[];
  fallback: boolean;
}

export interface TweakResult {
  summary: string;
  applied_count: number;
  proposals: Proposal[];
  graph: GraphState;
}

export interface OrganizeResult {
  summary: string;
  created_clusters: number;
  assigned_count: number;
  tagged_count: number;
  refined_count: number;
  proposals: Proposal[];
  graph: GraphState;
}

export interface CaptureServiceHandle {
  ingestCapture(input: {
    text: string;
    source: "web" | "phone" | "watch";
    captured_at?: string;
  }): Promise<IngestResult>;
  ingestSource(input: SourceIngestInput): Promise<SourceIngestResult>;
  ingestMedia(input: MediaIngestInput): Promise<MediaIngestResult>;
  applyTweak(instruction: string): Promise<TweakResult>;
  organizeBoard(): Promise<OrganizeResult>;
}

/**
 * Deterministic spiral placement: start from the hinted neighborhood, then walk outward on a
 * golden-angle spiral until the spot is at least MIN_NODE_DISTANCE from every existing node.
 */
export function computePlacement(hint: PlacementHint, existingNodes: PlacementNode[]): { x: number; y: number } {
  const isFree = (x: number, y: number): boolean =>
    existingNodes.every((node) => Math.hypot(node.x - x, node.y - y) >= MIN_NODE_DISTANCE);

  let baseX = 0;
  let baseY = 0;

  const near = existingNodes.find((node) => node.id === hint.near_node_id);
  if (near) {
    baseX = near.x + PLACEMENT_OFFSET.x;
    baseY = near.y + PLACEMENT_OFFSET.y;
  } else {
    const members = hint.cluster_id
      ? existingNodes.filter((node) => node.cluster_id === hint.cluster_id)
      : [];
    if (members.length > 0) {
      baseX = members.reduce((sum, node) => sum + node.x, 0) / members.length + PLACEMENT_OFFSET.x;
      baseY = members.reduce((sum, node) => sum + node.y, 0) / members.length + PLACEMENT_OFFSET.y;
    } else if (existingNodes.length > 0) {
      // Clean-grid default: one slot past the rightmost occupied node.
      baseX = Math.max(...existingNodes.map((node) => node.x)) + PLACEMENT_OFFSET.x;
      baseY = 0;
    }
  }

  const round = (value: number): number => Math.round(value * 100) / 100;
  if (isFree(baseX, baseY)) return { x: round(baseX), y: round(baseY) };

  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  for (let attempt = 1; attempt <= 600; attempt++) {
    const radius = 200 * Math.sqrt(attempt);
    const angle = attempt * goldenAngle;
    const x = baseX + radius * Math.cos(angle);
    const y = baseY + radius * Math.sin(angle);
    if (isFree(x, y)) return { x: round(x), y: round(y) };
  }

  throw new Error("computePlacement: no free slot found");
}

function resolvePayload(value: unknown, mapping: Map<string, string>): unknown {
  if (typeof value === "string") return mapping.get(value) ?? value;
  if (Array.isArray(value)) return value.map((entry) => resolvePayload(entry, mapping));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, resolvePayload(entry, mapping)]),
    );
  }
  return value;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(1)} ${units[index]}`;
}

export function CaptureService(store: MindStore, llm: LlmClient): CaptureServiceHandle {
  const snapshotSummary = (label: string, text: string): string => `${label}: ${text.trim().slice(0, 60)}`;

  async function ingestCapture(input: {
    text: string;
    source: "web" | "phone" | "watch";
    captured_at?: string;
  }): Promise<IngestResult> {
    const text = input.text ?? "";
    if (text.trim().length === 0) throw new Error("Capture text is empty");

    const urlMatch = extractUrlFromInput(text);
    if (urlMatch !== null) {
      const result = await ingestSource({
        url: urlMatch.url,
        ...(urlMatch.note.length > 0 ? { note: urlMatch.note } : {}),
        source: input.source,
      });
      const capture =
        result.capture ??
        store.createCapture({
          text,
          source: input.source,
          captured_at: input.captured_at,
        });
      return {
        capture,
        nodes: [result.node],
        edges: result.edges,
        proposals: result.proposals,
        fallback: result.fallback,
      };
    }

    const capture = store.createCapture({
      text,
      source: input.source,
      captured_at: input.captured_at,
    });
    const board = store.getCompactBoardSummary();
    const userFeedback = store.listSuggestionFeedback(20);
    const feedbackBlock =
      userFeedback.length > 0 ? `\n\nPast suggestion feedback (accepted/rejected with reasons):\n${JSON.stringify(userFeedback)}` : "";

    try {
      const raw = await llm.chatJson(
        CAPTURE_SYSTEM_PROMPT,
        `Existing board JSON:\n${JSON.stringify(board)}${feedbackBlock}\n\nNew capture (${capture.source}):\n${text}`,
        { maxTokens: 65536 },
      );
      const parsedJson: unknown = JSON.parse(raw);
      const analysis = CaptureAnalysisSchema.parse(parsedJson);

      const existingClusterIds = new Set(board.clusters.map((cluster) => cluster.id));
      const knownNodeIds = new Set(board.nodes.map((node) => node.id));
      const placedNodes: PlacementNode[] = board.nodes.map((node) => ({
        id: node.id,
        x: node.x,
        y: node.y,
        cluster_id: node.cluster_id,
      }));
      const tempToReal = new Map<string, string>();
      const createdNodes: MindNode[] = [];
      let clusterChanged = false;

      for (const nodeSpec of analysis.nodes_to_add) {
        const placement = computePlacement(
          { near_node_id: nodeSpec.near_node_id, cluster_id: nodeSpec.cluster_id },
          placedNodes,
        );
        const clusterId =
          nodeSpec.cluster_id && existingClusterIds.has(nodeSpec.cluster_id) ? nodeSpec.cluster_id : null;
        const node = store.createNode({
          title: nodeSpec.title,
          body: nodeSpec.body,
          themes: nodeSpec.themes,
          cluster_id: clusterId,
          x: placement.x,
          y: placement.y,
          capture_ids: [capture.id],
          meta: {},
        });
        if (node.cluster_id !== null) clusterChanged = true;
        tempToReal.set(nodeSpec.temp_id, node.id);
        placedNodes.push({ id: node.id, x: node.x, y: node.y, cluster_id: node.cluster_id });
        createdNodes.push(node);
        knownNodeIds.add(node.id);
      }

      const resolveRef = (ref: string): string | null => {
        const mapped = tempToReal.get(ref);
        if (mapped) return mapped;
        return knownNodeIds.has(ref) ? ref : null;
      };

      const createdEdges: Edge[] = [];
      for (const edgeSpec of analysis.edges_to_add) {
        const fromId = resolveRef(edgeSpec.from_ref);
        const toId = resolveRef(edgeSpec.to_node_id);
        if (!fromId || !toId || fromId === toId) continue;
        try {
          createdEdges.push(
            store.createEdge({
              from_node_id: fromId,
              to_node_id: toId,
              relation: edgeSpec.relation,
              reason: edgeSpec.reason,
              strength: edgeSpec.strength,
            }),
          );
        } catch {
          // Unresolvable or duplicate edge: skip safely; the capture itself is already persisted.
        }
      }

      // Auto-group: only nodes that are still unclustered may join a brand-new cluster.
      for (const clusterSpec of analysis.clusters_to_create) {
        const current = new Map(store.getGraph().nodes.map((node) => [node.id, node]));
        const memberIds = [...new Set(clusterSpec.node_ids.map((ref) => resolveRef(ref)))]
          .filter((id): id is string => id !== null)
          .filter((id) => current.get(id)?.cluster_id === null);
        if (memberIds.length < 2) continue;
        store.createCluster({ title: clusterSpec.title, summary: clusterSpec.summary, node_ids: memberIds });
        clusterChanged = true;
      }

      // Additive theme tags on existing nodes: union with what they already carry.
      const currentNodes = new Map(store.getGraph().nodes.map((node) => [node.id, node]));
      for (const themeUpdate of analysis.theme_updates) {
        const nodeId = resolveRef(themeUpdate.node_id);
        if (nodeId === null) continue;
        const node = currentNodes.get(nodeId);
        if (!node) continue;
        store.updateNode(nodeId, { themes: normalizeThemes([...node.themes, ...themeUpdate.add_themes]) });
      }

      const createdProposals: Proposal[] = analysis.proposals.map((proposalSpec) =>
        store.createProposal({
          capture_id: capture.id,
          op: proposalSpec.op,
          payload: resolvePayload(proposalSpec.payload, tempToReal) as Record<string, unknown>,
          reason: proposalSpec.reason,
        }),
      );

      if (clusterChanged) autoPullUnpinned(store);

      store.writeSnapshot("llm_auto_add", snapshotSummary("Captured", text));

      return { capture, nodes: createdNodes, edges: createdEdges, proposals: createdProposals, fallback: false };
    } catch (err) {
      const fallbackTitle = text.trim().slice(0, 60);
      const placement = computePlacement({}, board.nodes);
      const node = store.createNode({
        title: fallbackTitle,
        body: text,
        x: placement.x,
        y: placement.y,
        capture_ids: [capture.id],
        meta: { llm_fallback: true, llm_error: String(err) },
      });
      store.writeSnapshot("llm_auto_add", snapshotSummary("Captured", text));
      return { capture, nodes: [node], edges: [], proposals: [], fallback: true };
    }
  }

  async function ingestSource(input: SourceIngestInput): Promise<SourceIngestResult> {
    const normalized = normalizeUrl(input.url);
    const trimmedNote = input.note?.trim() ?? "";
    const captureSource = input.source ?? "web";

    const attachNode = input.attach_to_node_id
      ? store.getGraph().nodes.find((node) => node.id === input.attach_to_node_id)
      : undefined;

    const existing = store.findActiveSourceByUrl(normalized);
    if (existing !== null) {
      const edges: Edge[] = [];
      if (attachNode && attachNode.id !== existing.id) {
        const edge = store.createEdge({
          from_node_id: attachNode.id,
          to_node_id: existing.id,
          relation: "part_of",
          reason: "Attached source",
        });
        edges.push(edge);
        store.writeSnapshot("user", snapshotSummary("Attached source", existing.title));
      }
      return { node: existing, edges, proposals: [], reused: true, fallback: false };
    }

    const preview = await fetchUrlPreview(normalized);
    const rawText = trimmedNote.length > 0 ? `${normalized}\n${trimmedNote}` : normalized;
    const capture = store.createCapture({ text: rawText, source: captureSource });
    const board = store.getCompactBoardSummary();
    const excerpt = preview.source.extracted_text?.slice(0, 3000) ?? null;

    const sourcePayload = {
      url: normalized,
      domain: preview.source.domain,
      title: preview.title,
      description: preview.source.description,
      image_url: preview.source.image_url,
      favicon_url: preview.source.favicon_url,
      site_name: preview.source.site_name,
      fetched_at: preview.source.fetched_at,
      fetch_error: preview.source.fetch_error,
      note: trimmedNote.length > 0 ? trimmedNote : null,
      extracted_text_excerpt: excerpt,
    };

    try {
      const raw = await llm.chatJson(
        CAPTURE_SYSTEM_PROMPT,
        `Existing board JSON:\n${JSON.stringify(board)}\n\nNew source capture (${captureSource}):\n${JSON.stringify(sourcePayload)}\n\nThis is a URL source card. Return nodes_to_add with one source card that summarizes the source's actual ideas and connects them to relevant existing nodes. Do not invent ideas absent from the source metadata, excerpt, or note.`,
        { tier: "fast", maxTokens: 65536 },
      );
      const parsedJson: unknown = JSON.parse(raw);
      const analysis = CaptureAnalysisSchema.parse(parsedJson);

      const existingClusterIds = new Set(board.clusters.map((cluster) => cluster.id));
      const knownNodeIds = new Set(board.nodes.map((node) => node.id));
      const placedNodes: PlacementNode[] = board.nodes.map((node) => ({
        id: node.id,
        x: node.x,
        y: node.y,
        cluster_id: node.cluster_id,
      }));
      const tempToReal = new Map<string, string>();

      const nodeSpec = analysis.nodes_to_add[0]!;
      const placement = computePlacement(
        {
          near_node_id: attachNode?.id ?? nodeSpec.near_node_id ?? null,
          cluster_id: nodeSpec.cluster_id ?? null,
        },
        placedNodes,
      );
      const clusterId =
        nodeSpec.cluster_id && existingClusterIds.has(nodeSpec.cluster_id) ? nodeSpec.cluster_id : null;
      const title = nodeSpec.title.trim().length > 0 ? nodeSpec.title.trim() : preview.title;
      const body =
        nodeSpec.body.trim().length > 0
          ? nodeSpec.body.trim()
          : preview.source.description?.trim() || trimmedNote || normalized;
      const node = store.createNode({
        title,
        body,
        kind: "source",
        source: preview.source,
        themes: nodeSpec.themes,
        cluster_id: clusterId,
        x: placement.x,
        y: placement.y,
        capture_ids: [capture.id],
        meta: {},
      });
      tempToReal.set(nodeSpec.temp_id, node.id);
      placedNodes.push({ id: node.id, x: node.x, y: node.y, cluster_id: node.cluster_id });
      knownNodeIds.add(node.id);
      let clusterChanged = node.cluster_id !== null;

      const resolveRef = (ref: string): string | null => {
        const mapped = tempToReal.get(ref);
        if (mapped) return mapped;
        return knownNodeIds.has(ref) ? ref : null;
      };

      const createdEdges: Edge[] = [];
      for (const edgeSpec of analysis.edges_to_add) {
        const fromId = resolveRef(edgeSpec.from_ref);
        const toId = resolveRef(edgeSpec.to_node_id);
        if (!fromId || !toId || fromId === toId) continue;
        try {
          createdEdges.push(
            store.createEdge({
              from_node_id: fromId,
              to_node_id: toId,
              relation: edgeSpec.relation,
              reason: edgeSpec.reason,
              strength: edgeSpec.strength,
            }),
          );
        } catch {
          // Unresolvable or duplicate edge: skip safely; the capture itself is already persisted.
        }
      }

      // Attaching a source to an existing idea always guarantees a link and nearby placement.
      if (attachNode && attachNode.id !== node.id) {
        try {
          const attachEdge = store.createEdge({
            from_node_id: attachNode.id,
            to_node_id: node.id,
            relation: "part_of",
            reason: "Attached source",
          });
          if (!createdEdges.some((edge) => edge.id === attachEdge.id)) createdEdges.push(attachEdge);
        } catch {
          // Self-loop or invalid reference; the source node still exists on the board.
        }
      }

      for (const clusterSpec of analysis.clusters_to_create) {
        const current = new Map(store.getGraph().nodes.map((currentNode) => [currentNode.id, currentNode]));
        const memberIds = [...new Set(clusterSpec.node_ids.map((ref) => resolveRef(ref)))]
          .filter((id): id is string => id !== null)
          .filter((id) => current.get(id)?.cluster_id === null);
        if (memberIds.length < 2) continue;
        store.createCluster({ title: clusterSpec.title, summary: clusterSpec.summary, node_ids: memberIds });
        clusterChanged = true;
      }

      const currentNodes = new Map(store.getGraph().nodes.map((currentNode) => [currentNode.id, currentNode]));
      for (const themeUpdate of analysis.theme_updates) {
        const nodeId = resolveRef(themeUpdate.node_id);
        if (nodeId === null) continue;
        const currentNode = currentNodes.get(nodeId);
        if (!currentNode) continue;
        store.updateNode(nodeId, { themes: normalizeThemes([...currentNode.themes, ...themeUpdate.add_themes]) });
      }

      const createdProposals: Proposal[] = analysis.proposals.map((proposalSpec) =>
        store.createProposal({
          capture_id: capture.id,
          op: proposalSpec.op,
          payload: resolvePayload(proposalSpec.payload, tempToReal) as Record<string, unknown>,
          reason: proposalSpec.reason,
        }),
      );

      if (clusterChanged) autoPullUnpinned(store);

      store.writeSnapshot("llm_auto_add", snapshotSummary("Captured source", title));

      return { capture, node, edges: createdEdges, proposals: createdProposals, reused: false, fallback: false };
    } catch (err) {
      const placement = computePlacement({ near_node_id: attachNode?.id ?? null }, board.nodes);
      const fallbackTitle = preview.title || normalized;
      const fallbackBody = preview.source.description?.trim() || trimmedNote || normalized;
      const node = store.createNode({
        title: fallbackTitle,
        body: fallbackBody,
        kind: "source",
        source: preview.source,
        themes: [],
        x: placement.x,
        y: placement.y,
        capture_ids: [capture.id],
        meta: { llm_fallback: true, llm_error: String(err) },
      });
      const edges: Edge[] = [];
      if (attachNode && attachNode.id !== node.id) {
        try {
          edges.push(
            store.createEdge({
              from_node_id: attachNode.id,
              to_node_id: node.id,
              relation: "part_of",
              reason: "Attached source",
            }),
          );
        } catch {
          // Invalid attachment target: keep the source node persisted anyway.
        }
      }
      store.writeSnapshot("llm_auto_add", snapshotSummary("Captured source", fallbackTitle));
      return { capture, node, edges, proposals: [], reused: false, fallback: true };
    }
  }

  async function ingestMedia(input: MediaIngestInput): Promise<MediaIngestResult> {
    const trimmedNote = input.note?.trim() ?? "";
    const saved = await saveUploadedMedia(input.file, {
      mediaDir: input.mediaDir,
      ...(input.backupDir !== undefined ? { backupDir: input.backupDir } : {}),
    });

    const rawText =
      trimmedNote.length > 0 ? `[file: ${saved.originalName}] ${trimmedNote}` : `[file: ${saved.originalName}]`;
    const capture = store.createCapture({ text: rawText, source: "web" });
    const description = trimmedNote.length > 0 ? trimmedNote : formatBytes(saved.sizeBytes);
    const sourceMeta: SourceMeta = {
      url: saved.url,
      domain: "local",
      site_name: saved.originalName,
      description,
      image_url: saved.mediaKind === "image" ? saved.url : null,
      favicon_url: null,
      extracted_text: saved.extractedText,
      fetched_at: new Date().toISOString(),
      fetch_error: null,
      read: false,
      media_kind: saved.mediaKind,
      mime_type: saved.mimeType,
      file_name: saved.originalName,
      size_bytes: saved.sizeBytes,
    };

    const attachNode = input.attach_to_node_id
      ? store.getGraph().nodes.find((node) => node.id === input.attach_to_node_id)
      : undefined;
    const board = store.getCompactBoardSummary();
    const excerpt = saved.extractedText?.slice(0, 3000) ?? null;
    const mediaPayload = {
      url: saved.url,
      original_name: saved.originalName,
      media_kind: saved.mediaKind,
      mime_type: saved.mimeType,
      size_bytes: saved.sizeBytes,
      note: trimmedNote.length > 0 ? trimmedNote : null,
      extracted_text_excerpt: excerpt,
    };

    try {
      const raw = await llm.chatJson(
        CAPTURE_SYSTEM_PROMPT,
        `Existing board JSON:\n${JSON.stringify(board)}\n\nNew local media capture (web):\n${JSON.stringify(mediaPayload)}\n\nThis is a local media source card. Return nodes_to_add with one source card that summarizes the media's actual ideas and connects it to relevant existing nodes. Do not invent ideas absent from the filename, note, or excerpt.`,
        { tier: "fast", maxTokens: 65536 },
      );
      const parsedJson: unknown = JSON.parse(raw);
      const analysis = CaptureAnalysisSchema.parse(parsedJson);

      const existingClusterIds = new Set(board.clusters.map((cluster) => cluster.id));
      const knownNodeIds = new Set(board.nodes.map((node) => node.id));
      const placedNodes: PlacementNode[] = board.nodes.map((node) => ({
        id: node.id,
        x: node.x,
        y: node.y,
        cluster_id: node.cluster_id,
      }));
      const tempToReal = new Map<string, string>();

      const nodeSpec = analysis.nodes_to_add[0]!;
      const placement = computePlacement(
        {
          near_node_id: attachNode?.id ?? nodeSpec.near_node_id ?? null,
          cluster_id: nodeSpec.cluster_id ?? null,
        },
        placedNodes,
      );
      const clusterId =
        nodeSpec.cluster_id && existingClusterIds.has(nodeSpec.cluster_id) ? nodeSpec.cluster_id : null;
      const title = nodeSpec.title.trim().length > 0 ? nodeSpec.title.trim() : saved.originalName;
      const body =
        nodeSpec.body.trim().length > 0
          ? nodeSpec.body.trim()
          : trimmedNote || description || saved.originalName;
      const node = store.createNode({
        title,
        body,
        kind: "source",
        source: sourceMeta,
        themes: nodeSpec.themes,
        cluster_id: clusterId,
        x: placement.x,
        y: placement.y,
        capture_ids: [capture.id],
        meta: {},
      });
      tempToReal.set(nodeSpec.temp_id, node.id);
      placedNodes.push({ id: node.id, x: node.x, y: node.y, cluster_id: node.cluster_id });
      knownNodeIds.add(node.id);
      let clusterChanged = node.cluster_id !== null;

      const resolveRef = (ref: string): string | null => {
        const mapped = tempToReal.get(ref);
        if (mapped) return mapped;
        return knownNodeIds.has(ref) ? ref : null;
      };

      const createdEdges: Edge[] = [];
      for (const edgeSpec of analysis.edges_to_add) {
        const fromId = resolveRef(edgeSpec.from_ref);
        const toId = resolveRef(edgeSpec.to_node_id);
        if (!fromId || !toId || fromId === toId) continue;
        try {
          createdEdges.push(
            store.createEdge({
              from_node_id: fromId,
              to_node_id: toId,
              relation: edgeSpec.relation,
              reason: edgeSpec.reason,
              strength: edgeSpec.strength,
            }),
          );
        } catch {
          // Unresolvable or duplicate edge: skip safely; the capture itself is already persisted.
        }
      }

      // Attaching uploaded media to an existing idea always guarantees a link and nearby placement.
      if (attachNode && attachNode.id !== node.id) {
        try {
          const attachEdge = store.createEdge({
            from_node_id: attachNode.id,
            to_node_id: node.id,
            relation: "part_of",
            reason: "Attached source",
          });
          if (!createdEdges.some((edge) => edge.id === attachEdge.id)) createdEdges.push(attachEdge);
        } catch {
          // Self-loop or invalid reference; the source node still exists on the board.
        }
      }

      for (const clusterSpec of analysis.clusters_to_create) {
        const current = new Map(store.getGraph().nodes.map((currentNode) => [currentNode.id, currentNode]));
        const memberIds = [...new Set(clusterSpec.node_ids.map((ref) => resolveRef(ref)))]
          .filter((id): id is string => id !== null)
          .filter((id) => current.get(id)?.cluster_id === null);
        if (memberIds.length < 2) continue;
        store.createCluster({ title: clusterSpec.title, summary: clusterSpec.summary, node_ids: memberIds });
        clusterChanged = true;
      }

      const currentNodes = new Map(store.getGraph().nodes.map((currentNode) => [currentNode.id, currentNode]));
      for (const themeUpdate of analysis.theme_updates) {
        const nodeId = resolveRef(themeUpdate.node_id);
        if (nodeId === null) continue;
        const currentNode = currentNodes.get(nodeId);
        if (!currentNode) continue;
        store.updateNode(nodeId, { themes: normalizeThemes([...currentNode.themes, ...themeUpdate.add_themes]) });
      }

      const createdProposals: Proposal[] = analysis.proposals.map((proposalSpec) =>
        store.createProposal({
          capture_id: capture.id,
          op: proposalSpec.op,
          payload: resolvePayload(proposalSpec.payload, tempToReal) as Record<string, unknown>,
          reason: proposalSpec.reason,
        }),
      );

      if (clusterChanged) autoPullUnpinned(store);

      store.writeSnapshot("llm_auto_add", snapshotSummary("Captured media", title));

      return { capture, node, edges: createdEdges, proposals: createdProposals, fallback: false };
    } catch (err) {
      const placement = computePlacement({ near_node_id: attachNode?.id ?? null }, board.nodes);
      const node = store.createNode({
        title: saved.originalName,
        body: trimmedNote || description || saved.originalName,
        kind: "source",
        source: sourceMeta,
        themes: [],
        x: placement.x,
        y: placement.y,
        capture_ids: [capture.id],
        meta: { llm_fallback: true, llm_error: String(err) },
      });
      const edges: Edge[] = [];
      if (attachNode && attachNode.id !== node.id) {
        try {
          edges.push(
            store.createEdge({
              from_node_id: attachNode.id,
              to_node_id: node.id,
              relation: "part_of",
              reason: "Attached source",
            }),
          );
        } catch {
          // Invalid attachment target: keep the source node persisted anyway.
        }
      }
      store.writeSnapshot("llm_auto_add", snapshotSummary("Captured media", saved.originalName));
      return { capture, node, edges, proposals: [], fallback: true };
    }
  }

  async function applyTweak(instruction: string): Promise<TweakResult> {
    const trimmed = instruction.trim();
    if (trimmed.length === 0) throw new Error("Tweak instruction is empty");

    const board = store.getCompactBoardSummary();
    const raw = await llm.chatJson(
      TWEAK_SYSTEM_PROMPT,
      `Existing board JSON:\n${JSON.stringify(board)}\n\nTweak instruction:\n${trimmed}`,
      { maxTokens: 65536 },
    );
    const parsedJson: unknown = JSON.parse(raw);
    const analysis = TweakAnalysisSchema.parse(parsedJson);

    let appliedCount = 0;
    store.transaction(() => {
      for (const action of analysis.direct_actions) {
        switch (action.action) {
          case "update_node": {
            const patch: Partial<Pick<MindNode, "title" | "body" | "cluster_id">> = {};
            if (action.title !== undefined) patch.title = action.title;
            if (action.body !== undefined) patch.body = action.body;
            if (action.cluster_id !== undefined) patch.cluster_id = action.cluster_id;
            if (store.updateNode(action.node_id, patch) !== null) appliedCount += 1;
            break;
          }
          case "archive_node":
            if (store.archiveNode(action.node_id) !== null) appliedCount += 1;
            break;
          case "add_edge":
            try {
              store.createEdge({
                from_node_id: action.from_node_id,
                to_node_id: action.to_node_id,
                relation: action.relation,
                reason: action.reason,
                strength: action.strength,
              });
              appliedCount += 1;
            } catch {
              // Invalid reference or self-loop: leave the board untouched.
            }
            break;
          case "delete_edge":
            if (store.deleteEdge(action.edge_id)) appliedCount += 1;
            break;
          case "rename_cluster":
            if (
              store.updateCluster(action.cluster_id, {
                title: action.title,
                ...(action.summary !== undefined ? { summary: action.summary } : {}),
              }) !== null
            ) {
              appliedCount += 1;
            }
            break;
        }
      }
    });

    const proposals = analysis.proposals.map((proposalSpec) =>
      store.createProposal({
        op: proposalSpec.op,
        payload: proposalSpec.payload,
        reason: proposalSpec.reason,
      }),
    );
    store.writeSnapshot("user", snapshotSummary("Tweak", trimmed));

    return { summary: analysis.summary, applied_count: appliedCount, proposals, graph: store.getGraph() };
  }

  async function organizeBoard(): Promise<OrganizeResult> {
    const board = store.getCompactBoardSummary();
    const userFeedback = store.listSuggestionFeedback(20);
    const feedbackBlock =
      userFeedback.length > 0 ? `\n\nPast suggestion feedback (accepted/rejected with reasons):\n${JSON.stringify(userFeedback)}` : "";
    const raw = await llm.chatJson(
      ORGANIZE_SYSTEM_PROMPT,
      `Full board JSON:\n${JSON.stringify(board)}${feedbackBlock}`,
      // Thinking tier: needs 64K completion budget so reasoning tokens never starve JSON output.
      { tier: "thinking", maxTokens: 65536 },
    );
    const parsedJson: unknown = JSON.parse(raw);
    const analysis = OrganizeAnalysisSchema.parse(parsedJson);

    // First-ever pass: snapshot the untouched board so Undo has a baseline to return to.
    if (store.listSnapshots().length === 0) {
      store.writeSnapshot("user", "Before Find Themes");
    }

    const existingClusterIds = new Set(board.clusters.map((cluster) => cluster.id));
    const knownNodeIds = new Set(board.nodes.map((node) => node.id));
    const knownEdgeIds = new Set(board.edges.map((edge) => edge.id));
    const ideaNodeIds = new Set(
      store.getGraph().nodes.filter((node) => node.kind === "idea").map((node) => node.id),
    );
    let createdClusters = 0;
    let assignedCount = 0;
    let taggedCount = 0;
    let refinedCount = 0;
    const createdProposals: Proposal[] = [];

    store.transaction(() => {
      for (const clusterSpec of analysis.clusters_to_create) {
        const current = new Map(store.getGraph().nodes.map((node) => [node.id, node]));
        const memberIds = [...new Set(clusterSpec.node_ids.filter((id) => knownNodeIds.has(id)))].filter(
          (id) => current.get(id)?.cluster_id === null,
        );
        // A "cluster" of one is just an unclustered note; leave it out instead of a fake theme.
        if (memberIds.length < 2) continue;
        store.createCluster({ title: clusterSpec.title, summary: clusterSpec.summary, node_ids: memberIds });
        createdClusters += 1;
        assignedCount += memberIds.length;
      }

      for (const assignment of analysis.cluster_assignments) {
        if (!existingClusterIds.has(assignment.cluster_id) || !knownNodeIds.has(assignment.node_id)) continue;
        const node = store.getGraph().nodes.find((item) => item.id === assignment.node_id);
        // Already-clustered nodes are never silently moved; those restructures belong in proposals.
        if (!node || node.cluster_id !== null) continue;
        if (store.updateNode(assignment.node_id, { cluster_id: assignment.cluster_id }) !== null) assignedCount += 1;
      }

      for (const tagging of analysis.node_themes) {
        if (!knownNodeIds.has(tagging.node_id)) continue;
        if (store.updateNode(tagging.node_id, { themes: tagging.themes }) !== null) taggedCount += 1;
      }

      for (const refinement of analysis.node_refinements) {
        // Only active idea cards may be refined; never rewrite source cards or unknown ids.
        if (!ideaNodeIds.has(refinement.node_id)) continue;
        if (store.updateNode(refinement.node_id, { title: refinement.title, body: refinement.body }) !== null) {
          refinedCount += 1;
        }
      }

      for (const refinement of analysis.cluster_refinements) {
        if (!existingClusterIds.has(refinement.cluster_id)) continue;
        if (
          store.updateCluster(refinement.cluster_id, {
            title: refinement.title,
            summary: refinement.summary,
          }) !== null
        ) {
          refinedCount += 1;
        }
      }

      for (const strengthUpdate of analysis.edge_strengths) {
        if (!knownEdgeIds.has(strengthUpdate.edge_id)) continue;
        store.updateEdge(strengthUpdate.edge_id, { strength: strengthUpdate.strength });
      }

      if (createdClusters > 0 || assignedCount > 0) autoPullUnpinned(store);

      for (const proposalSpec of analysis.proposals) {
        createdProposals.push(
          store.createProposal({
            op: proposalSpec.op,
            payload: proposalSpec.payload,
            reason: proposalSpec.reason,
          }),
        );
      }
    });

    store.writeSnapshot("llm_auto_add", snapshotSummary("Found themes", analysis.summary));

    return {
      summary: analysis.summary,
      created_clusters: createdClusters,
      assigned_count: assignedCount,
      tagged_count: taggedCount,
      refined_count: refinedCount,
      proposals: createdProposals,
      graph: store.getGraph(),
    };
  }

  return { ingestCapture, ingestSource, ingestMedia, applyTweak, organizeBoard };
}
