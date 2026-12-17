import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test, vi } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MindStore, normalizeEdgeStrength } from "../src/db/store";
import type {
  EdgeRelation,
  InsightOrigin,
  InsightStatus,
  ResearchBrief,
  SourceMeta,
  SuggestionKind,
  SuggestionStatus,
} from "../src/db/types";

describe("MindStore schema and CRUD", () => {
  let store: MindStore;

  beforeEach(() => {
    store = new MindStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  test("initializes all tables, including reserved tasks, and exposes canonical export shape", () => {
    const exported = store.getExportJson();
    expect(typeof exported.exported_at).toBe("string");
    expect(exported.captures).toEqual([]);
    expect(exported.clusters).toEqual([]);
    expect(exported.nodes).toEqual([]);
    expect(exported.edges).toEqual([]);
    expect(exported.proposals).toEqual([]);
    expect(exported.tasks).toEqual([]);
    expect(exported.insights).toEqual([]);
    expect(exported.suggestions).toEqual([]);

    const node = store.createNode({ title: "first", body: "body", x: 10, y: 20 });
    const graph = store.getGraph();
    expect(graph.nodes).toHaveLength(1);
    expect(graph.nodes[0]?.id).toBe(node.id);
    expect(graph.snapshots).toEqual([]);
    expect(graph.suggestions).toEqual([]);
  });

  test("persists captures and returns only those referenced by returned nodes", () => {
    const capture = store.createCapture({
      text: "a captured thought",
      source: "phone",
      captured_at: "2026-01-02T03:04:05.000Z",
    });
    expect(capture.created_at).toBe("2026-01-02T03:04:05.000Z");
    expect(capture.source).toBe("phone");

    const referenced = store.createNode({
      title: "linked",
      body: "body",
      x: 0,
      y: 0,
      capture_ids: [capture.id],
    });
    const unreferenced = store.createCapture({ text: "orphan", source: "web" });

    const graph = store.getGraph();
    expect(graph.captures.map((item) => item.id)).toEqual([capture.id]);
    expect(graph.captures.map((item) => item.id)).not.toContain(unreferenced.id);

    store.archiveNode(referenced.id);
    expect(store.getGraph().captures).toEqual([]);
    expect(store.getGraph(true).captures.map((item) => item.id)).toContain(capture.id);
  });

  test("create/update/archive nodes with defaults and meta round-trip", () => {
    const node = store.createNode({ title: "idea", body: "text", x: 5, y: 6 });
    expect(node.status).toBe("active");
    expect(node.pinned).toBe(false);
    expect(node.cluster_id).toBeNull();
    expect(node.capture_ids).toEqual([]);
    expect(node.meta).toEqual({});

    const updated = store.updateNode(node.id, {
      title: "idea v2",
      body: "text v2",
      x: 12,
      y: 13,
      pinned: true,
      meta: { source: "manual", score: 2 },
    });
    if (updated === null) throw new Error("updateNode returned null for an existing node");
    expect(updated.title).toBe("idea v2");
    expect(updated.body).toBe("text v2");
    expect(updated.x).toBe(12);
    expect(updated.y).toBe(13);
    expect(updated.pinned).toBe(true);
    expect(updated.meta).toEqual({ source: "manual", score: 2 });
    expect(updated.updated_at >= node.updated_at).toBe(true);
    expect(updated.last_revisited_at >= node.last_revisited_at).toBe(true);

    expect(store.updateNode("node_missing", { title: "x" })).toBeNull();

    const archived = store.archiveNode(node.id);
    expect(archived?.status).toBe("archived");
    expect(store.getGraph().nodes).toEqual([]);
    expect(store.getGraph(true).nodes).toHaveLength(1);
    expect(store.archiveNode("node_missing")).toBeNull();
  });

  test("clusters assign members, update, and detach members on archive", () => {
    const a = store.createNode({ title: "a", body: "a", x: 0, y: 0 });
    const b = store.createNode({ title: "b", body: "b", x: 0, y: 0 });

    const cluster = store.createCluster({ title: "Theme", node_ids: [a.id, b.id] });
    expect(cluster.summary).toBe("");
    expect(cluster.status).toBe("active");
    const graph = store.getGraph();
    expect(graph.nodes.find((node) => node.id === a.id)?.cluster_id).toBe(cluster.id);
    expect(graph.nodes.find((node) => node.id === b.id)?.cluster_id).toBe(cluster.id);

    const updated = store.updateCluster(cluster.id, { title: "Renamed", summary: "a summary" });
    expect(updated?.title).toBe("Renamed");
    expect(updated?.summary).toBe("a summary");
    expect(store.updateCluster("clu_missing", { title: "x" })).toBeNull();

    const archivedCluster = store.archiveCluster(cluster.id);
    expect(archivedCluster?.status).toBe("archived");
    const after = store.getGraph();
    expect(after.clusters).toEqual([]);
    expect(after.nodes.every((node) => node.cluster_id === null)).toBe(true);
    expect(store.archiveCluster("clu_missing")).toBeNull();
  });

  test("edges reject self-loops, deduplicate active copies, and delete", () => {
    const a = store.createNode({ title: "a", body: "a", x: 0, y: 0 });
    const b = store.createNode({ title: "b", body: "b", x: 0, y: 0 });

    expect(() =>
      store.createEdge({ from_node_id: a.id, to_node_id: a.id, relation: "manual" }),
    ).toThrow(/self-loop/);

    const first = store.createEdge({
      from_node_id: a.id,
      to_node_id: b.id,
      relation: "supports",
      reason: "a supports b",
    });
    const duplicate = store.createEdge({
      from_node_id: a.id,
      to_node_id: b.id,
      relation: "supports",
      reason: "ignored duplicate",
    });
    expect(duplicate.id).toBe(first.id);
    expect(store.getGraph().edges).toHaveLength(1);

    const opposite = store.createEdge({ from_node_id: b.id, to_node_id: a.id, relation: "supports" });
    expect(opposite.id).not.toBe(first.id);
    expect(store.getGraph().edges).toHaveLength(2);

    expect(store.deleteEdge(first.id)).toBe(true);
    expect(store.deleteEdge(first.id)).toBe(false);
    expect(store.getGraph().edges).toHaveLength(1);
  });

  test("getGraph hides edges with an archived endpoint, while getGraph(true) keeps them", () => {
    const a = store.createNode({ title: "a", body: "a", x: 0, y: 0 });
    const b = store.createNode({ title: "b", body: "b", x: 0, y: 0 });
    const edge = store.createEdge({ from_node_id: a.id, to_node_id: b.id, relation: "supports" });

    expect(store.getGraph().edges.map((item) => item.id)).toEqual([edge.id]);

    store.archiveNode(a.id);
    expect(store.getGraph().edges).toEqual([]);
    expect(store.getGraph().nodes.map((node) => node.id)).toEqual([b.id]);

    const full = store.getGraph(true);
    expect(full.edges.map((item) => item.id)).toEqual([edge.id]);
    expect(full.nodes.map((node) => node.id).sort()).toEqual([a.id, b.id].sort());
  });
});

function makeResearchBrief(overrides: Partial<ResearchBrief> = {}): ResearchBrief {
  return {
    status: "ready",
    summary: "Grounded summary.",
    solutions: [
      {
        title: "Approach",
        summary: "Do the thing.",
        tradeoffs: "",
        citation_urls: ["https://example.com/source"],
      },
    ],
    citations: [
      {
        url: "https://example.com/source",
        title: "Source",
        domain: "example.com",
        node_id: null,
        why_relevant: "Relevant.",
      },
    ],
    queries: ["query"],
    generated_at: "2026-01-01T00:00:00.000Z",
    auto_added_source_ids: [],
    error: null,
    ...overrides,
  };
}

function makeSourceMeta(url: string): SourceMeta {
  const parsed = new URL(url);
  return {
    url,
    domain: parsed.hostname,
    site_name: null,
    description: null,
    image_url: null,
    favicon_url: null,
    extracted_text: "readable text",
    fetched_at: "2026-01-01T00:00:00.000Z",
    fetch_error: null,
  };
}

describe("MindStore research briefs", () => {
  test("persists research briefs on nodes and clusters and parses invalid JSON as null", () => {
    const dir = mkdtempSync(join(tmpdir(), "mind-research-db-"));
    const dbPath = join(dir, "mind.db");
    try {
      const brief = makeResearchBrief({ auto_added_source_ids: ["node_a"] });
      const store = new MindStore(dbPath);
      try {
        const node = store.createNode({
          title: "Node with research",
          body: "body",
          research: brief,
          x: 0,
          y: 0,
        });
        expect(node.research).toEqual(brief);
        expect(store.getNode(node.id)?.research).toEqual(brief);
        expect(store.getGraph().nodes.find((item) => item.id === node.id)?.research).toEqual(brief);

        const cleared = store.updateNode(node.id, { research: null });
        expect(cleared?.research).toBeNull();
        expect(store.getNode(node.id)?.research).toBeNull();
        const updated = store.updateNode(node.id, { research: brief });
        expect(updated?.research).toEqual(brief);

        const clusterBrief = makeResearchBrief({
          status: "skipped",
          summary: "Nothing high value.",
          auto_added_source_ids: [],
        });
        const cluster = store.createCluster({ title: "Cluster", research: clusterBrief });
        expect(cluster.research).toEqual(clusterBrief);
        expect(store.getCluster(cluster.id)?.research).toEqual(clusterBrief);
        expect(store.getGraph().clusters.find((item) => item.id === cluster.id)?.research).toEqual(clusterBrief);
        expect(store.updateCluster(cluster.id, { research: null })?.research).toBeNull();
        expect(store.updateCluster(cluster.id, { research: clusterBrief })?.research).toEqual(clusterBrief);
      } finally {
        store.close();
      }

      const raw = new Database(dbPath);
      try {
        raw.run("UPDATE nodes SET research_json = ? WHERE title = ?", [
          "{invalid-json",
          "Node with research",
        ]);
        raw.run("UPDATE clusters SET research_json = ? WHERE title = ?", [
          JSON.stringify({ status: "bad" }),
          "Cluster",
        ]);
      } finally {
        raw.close();
      }

      const reopened = new MindStore(dbPath);
      try {
        expect(reopened.getGraph().nodes.find((node) => node.title === "Node with research")?.research).toBeNull();
        expect(reopened.getGraph().clusters.find((cluster) => cluster.title === "Cluster")?.research).toBeNull();
        const recoveredNode = reopened.getGraph().nodes.find((node) => node.title === "Node with research")!;
        expect(reopened.updateNode(recoveredNode.id, { research: makeResearchBrief() })?.research?.status).toBe(
          "ready",
        );
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("merge_nodes carries absorbed research to a null-research survivor and keeps survivor research", () => {
    const store = new MindStore(":memory:");
    try {
      const absorbedBrief = makeResearchBrief({
        summary: "Absorbed research.",
        auto_added_source_ids: ["node_src"],
      });
      const survivor = store.createNode({ title: "Survivor", body: "a", x: 0, y: 0 });
      const absorbed = store.createNode({
        title: "Absorbed",
        body: "b",
        x: 320,
        y: 0,
        research: absorbedBrief,
      });
      const proposal = store.createProposal({
        op: "merge_nodes",
        reason: "duplicate",
        payload: {
          source_node_ids: [survivor.id, absorbed.id],
          target_title: "Merged",
          target_body: "merged",
        },
      });
      store.approveProposal(proposal.id);
      expect(store.getNode(survivor.id)?.research).toEqual(absorbedBrief);
      expect(store.getNode(absorbed.id)?.status).toBe("archived");

      const ownBrief = makeResearchBrief({ summary: "Survivor's own research." });
      const otherBrief = makeResearchBrief({ summary: "Absorbed other research." });
      const survivor2 = store.createNode({ title: "Survivor 2", body: "a", x: 400, y: 0, research: ownBrief });
      const absorbed2 = store.createNode({ title: "Absorbed 2", body: "b", x: 720, y: 0, research: otherBrief });
      const proposal2 = store.createProposal({
        op: "merge_nodes",
        reason: "duplicate",
        payload: {
          source_node_ids: [survivor2.id, absorbed2.id],
          target_title: "Merged 2",
          target_body: "merged 2",
        },
      });
      store.approveProposal(proposal2.id);
      expect(store.getNode(survivor2.id)?.research).toEqual(ownBrief);
    } finally {
      store.close();
    }
  });

  test("dismissNodeResearch clears the brief, archives only active auto-added sources, and round-trips through snapshots", () => {
    const store = new MindStore(":memory:");
    try {
      const idea = store.createNode({ title: "Idea", body: "idea", x: 0, y: 0 });
      const auto1 = store.createNode({
        title: "Auto 1",
        body: "a1",
        kind: "source",
        source: makeSourceMeta("https://example.com/auto1"),
        x: 320,
        y: 0,
      });
      const auto2 = store.createNode({
        title: "Auto 2",
        body: "a2",
        kind: "source",
        source: makeSourceMeta("https://example.com/auto2"),
        x: 640,
        y: 0,
      });
      const manual = store.createNode({
        title: "Manual",
        body: "m",
        kind: "source",
        source: makeSourceMeta("https://example.com/manual"),
        x: 960,
        y: 0,
      });
      const brief = makeResearchBrief({ auto_added_source_ids: [auto1.id, auto2.id, idea.id] });
      store.updateNode(idea.id, { research: brief });
      const baseline = store.writeSnapshot("user", "baseline with research");

      const dismissed = store.dismissNodeResearch(idea.id, true);
      expect(dismissed.node.research).toBeNull();
      expect(dismissed.archivedSourceIds).toEqual([auto1.id, auto2.id]);
      expect(store.getNode(idea.id)?.research).toBeNull();
      expect(store.getNode(auto1.id)?.status).toBe("archived");
      expect(store.getNode(auto2.id)?.status).toBe("archived");
      expect(store.getNode(manual.id)?.status).toBe("active");
      expect(store.getNode(idea.id)?.status).toBe("active");

      const snapshots = store.listSnapshots();
      expect(snapshots).toHaveLength(2);
      expect(snapshots[0]?.actor).toBe("user");
      expect(snapshots[0]?.summary).toBe("Removed research brief");
      const dismissalSnapshotId = snapshots[0]!.id;

      store.restoreSnapshot(baseline.id);
      expect(store.getNode(idea.id)?.research).toEqual(brief);
      expect(store.getNode(auto1.id)?.status).toBe("active");
      expect(store.getNode(auto2.id)?.status).toBe("active");
      expect(store.getNode(manual.id)?.status).toBe("active");

      store.restoreSnapshot(dismissalSnapshotId);
      expect(store.getNode(idea.id)?.research).toBeNull();
      expect(store.getNode(auto1.id)?.status).toBe("archived");
      expect(store.getNode(auto2.id)?.status).toBe("archived");
      expect(store.getNode(manual.id)?.status).toBe("active");

      store.restoreSnapshot(baseline.id);
      const cleared = store.dismissNodeResearch(idea.id, false);
      expect(cleared.node.research).toBeNull();
      expect(cleared.archivedSourceIds).toEqual([]);
      expect(store.getNode(auto1.id)?.status).toBe("active");
      expect(store.getNode(auto2.id)?.status).toBe("active");
      expect(store.getNode(manual.id)?.status).toBe("active");

      expect(() => store.dismissNodeResearch("node_missing", true)).toThrow(/not found/i);
    } finally {
      store.close();
    }
  });

  test("dismissClusterResearch clears the brief, archives only active auto-added sources, and round-trips through snapshots", () => {
    const store = new MindStore(":memory:");
    try {
      const idea = store.createNode({ title: "Cluster idea", body: "body", x: 0, y: 0 });
      const autoSource = store.createNode({
        title: "Cluster source",
        body: "s",
        kind: "source",
        source: makeSourceMeta("https://example.com/cluster-auto"),
        x: 320,
        y: 0,
      });
      const otherSource = store.createNode({
        title: "Other source",
        body: "s",
        kind: "source",
        source: makeSourceMeta("https://example.com/other"),
        x: 640,
        y: 0,
      });
      const cluster = store.createCluster({ title: "Cluster", node_ids: [idea.id] });
      const brief = makeResearchBrief({ auto_added_source_ids: [autoSource.id, idea.id] });
      store.updateCluster(cluster.id, { research: brief });
      const baseline = store.writeSnapshot("user", "cluster baseline");

      const dismissed = store.dismissClusterResearch(cluster.id, true);
      expect(dismissed.cluster.research).toBeNull();
      expect(dismissed.archivedSourceIds).toEqual([autoSource.id]);
      expect(store.getCluster(cluster.id)?.research).toBeNull();
      expect(store.getNode(autoSource.id)?.status).toBe("archived");
      expect(store.getNode(otherSource.id)?.status).toBe("active");
      expect(store.getNode(idea.id)?.status).toBe("active");

      const snapshots = store.listSnapshots();
      expect(snapshots).toHaveLength(2);
      expect(snapshots[0]?.actor).toBe("user");
      expect(snapshots[0]?.summary).toBe("Removed research brief");
      const dismissalSnapshotId = snapshots[0]!.id;

      store.restoreSnapshot(baseline.id);
      expect(store.getCluster(cluster.id)?.research).toEqual(brief);
      expect(store.getNode(autoSource.id)?.status).toBe("active");

      store.restoreSnapshot(dismissalSnapshotId);
      expect(store.getCluster(cluster.id)?.research).toBeNull();
      expect(store.getNode(autoSource.id)?.status).toBe("archived");
      expect(store.getNode(otherSource.id)?.status).toBe("active");

      store.restoreSnapshot(baseline.id);
      const cleared = store.dismissClusterResearch(cluster.id, false);
      expect(cleared.cluster.research).toBeNull();
      expect(cleared.archivedSourceIds).toEqual([]);
      expect(store.getNode(autoSource.id)?.status).toBe("active");

      expect(() => store.dismissClusterResearch("clu_missing", true)).toThrow(/not found/i);
    } finally {
      store.close();
    }
  });

  test("migrates pre-research DBs additively and restores legacy snapshots with research null", () => {
    const dir = mkdtempSync(join(tmpdir(), "mind-pre-research-"));
    const dbPath = join(dir, "mind.db");
    try {
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE nodes (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          kind TEXT NOT NULL DEFAULT 'idea',
          source_json TEXT,
          cluster_id TEXT,
          themes_json TEXT NOT NULL DEFAULT '[]',
          x REAL NOT NULL DEFAULT 0,
          y REAL NOT NULL DEFAULT 0,
          pinned INTEGER NOT NULL DEFAULT 0,
          capture_ids_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_revisited_at TEXT NOT NULL,
          meta_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE TABLE clusters (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      legacy.run(
        `INSERT INTO nodes (
          id, title, body, status, kind, themes_json, x, y,
          created_at, updated_at, last_revisited_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          "node_legacy",
          "Legacy research-free idea",
          "legacy body",
          "active",
          "idea",
          '["Legacy"]',
          10,
          20,
          "2026-01-01T00:00:00.000Z",
          "2026-01-01T00:00:00.000Z",
          "2026-01-01T00:00:00.000Z",
        ],
      );
      legacy.run(
        "INSERT INTO clusters (id, title, summary, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        [
          "clu_legacy",
          "Legacy cluster",
          "legacy summary",
          "active",
          "2026-01-01T00:00:00.000Z",
          "2026-01-01T00:00:00.000Z",
        ],
      );
      legacy.close();

      let snapshotId = "";
      const brief = makeResearchBrief({ summary: "Persisted research." });
      const store = new MindStore(dbPath);
      try {
        expect(store.getNode("node_legacy")?.research).toBeNull();
        expect(store.getCluster("clu_legacy")?.research).toBeNull();
        expect(store.updateNode("node_legacy", { research: brief })?.research).toEqual(brief);
        expect(store.updateCluster("clu_legacy", { research: brief })?.research).toEqual(brief);
        snapshotId = store.writeSnapshot("user", "legacy snapshot baseline").id;
        const detail = store.getSnapshotDetail(snapshotId);
        expect(detail?.state.nodes[0]?.research).toEqual(brief);
        expect(detail?.state.clusters[0]?.research).toEqual(brief);
      } finally {
        store.close();
      }

      const raw = new Database(dbPath);
      try {
        const nodeColumns = raw.query("PRAGMA table_info(nodes)").all() as Array<{ name: string }>;
        const clusterColumns = raw.query("PRAGMA table_info(clusters)").all() as Array<{ name: string }>;
        expect(nodeColumns.some((column) => column.name === "research_json")).toBe(true);
        expect(clusterColumns.some((column) => column.name === "research_json")).toBe(true);

        const row = raw.query("SELECT state_blob FROM snapshots WHERE id = ?").get(snapshotId) as {
          state_blob: string;
        };
        const state = JSON.parse(row.state_blob) as {
          nodes: Array<Record<string, unknown>>;
          clusters: Array<Record<string, unknown>>;
        };
        for (const node of state.nodes) delete node.research;
        for (const cluster of state.clusters) delete cluster.research;
        raw.run("UPDATE snapshots SET state_blob = ? WHERE id = ?", [JSON.stringify(state), snapshotId]);
      } finally {
        raw.close();
      }

      const reopened = new MindStore(dbPath);
      try {
        expect(reopened.getNode("node_legacy")?.research).toEqual(brief);
        expect(reopened.getCluster("clu_legacy")?.research).toEqual(brief);

        reopened.restoreSnapshot(snapshotId);
        expect(reopened.getNode("node_legacy")?.research).toBeNull();
        expect(reopened.getCluster("clu_legacy")?.research).toBeNull();

        const detail = reopened.getSnapshotDetail(snapshotId);
        expect(detail?.state.nodes[0]?.research).toBeNull();
        expect(detail?.state.clusters[0]?.research).toBeNull();
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MindStore proposal approval", () => {
  let store: MindStore;

  beforeEach(() => {
    store = new MindStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  test("merge_nodes keeps the first source, unions captures, re-points edges, archives absorbed nodes", () => {
    const captureA = store.createCapture({ text: "a", source: "web" });
    const captureB = store.createCapture({ text: "b", source: "web" });
    const a = store.createNode({ title: "A", body: "body a", x: 0, y: 0, capture_ids: [captureA.id] });
    const b = store.createNode({ title: "B", body: "body b", x: 100, y: 0, capture_ids: [captureB.id] });
    const c = store.createNode({ title: "C", body: "body c", x: 200, y: 0 });

    store.createEdge({ from_node_id: a.id, to_node_id: c.id, relation: "supports" });
    store.createEdge({ from_node_id: b.id, to_node_id: c.id, relation: "same_pattern" });
    store.createEdge({ from_node_id: a.id, to_node_id: b.id, relation: "combines_with" });

    const proposal = store.createProposal({
      op: "merge_nodes",
      reason: "duplicate idea",
      payload: { source_node_ids: [a.id, b.id], target_title: "Merged", target_body: "merged body" },
    });

    const { proposal: approved, snapshot } = store.approveProposal(proposal.id);
    expect(approved.status).toBe("approved");
    expect(snapshot.actor).toBe("llm_approved");
    expect(snapshot.summary).toContain("merge_nodes");

    const graph = store.getGraph();
    const survivor = graph.nodes.find((node) => node.id === a.id);
    expect(survivor?.title).toBe("Merged");
    expect(survivor?.body).toBe("merged body");
    expect(survivor?.status).toBe("active");
    expect(new Set(survivor?.capture_ids)).toEqual(new Set([captureA.id, captureB.id]));

    expect(graph.nodes.find((node) => node.id === b.id)).toBeUndefined();
    expect(store.getGraph(true).nodes.find((node) => node.id === b.id)?.status).toBe("archived");

    const edges = graph.edges.filter((edge) => edge.from_node_id === a.id || edge.to_node_id === a.id);
    expect(edges).toHaveLength(2);
    expect(edges.some((edge) => edge.to_node_id === c.id && edge.relation === "supports")).toBe(true);
    expect(edges.some((edge) => edge.to_node_id === c.id && edge.relation === "same_pattern")).toBe(true);
    expect(edges.some((edge) => edge.to_node_id === b.id || edge.from_node_id === b.id)).toBe(false);

    expect(() => store.approveProposal(proposal.id)).toThrow(/not pending/);
    expect(() => store.approveProposal("prop_missing")).toThrow(/not found/);
  });

  test("create_cluster honors overrideTitle and assigns members", () => {
    const a = store.createNode({ title: "a", body: "a", x: 0, y: 0 });
    const b = store.createNode({ title: "b", body: "b", x: 0, y: 0 });
    const proposal = store.createProposal({
      op: "create_cluster",
      reason: "emergent theme",
      payload: { title: "Theme", summary: "summary", node_ids: [a.id, b.id] },
    });

    const { proposal: approved } = store.approveProposal(proposal.id, "Better Theme");
    expect(approved.status).toBe("approved");
    const graph = store.getGraph();
    expect(graph.clusters).toHaveLength(1);
    const cluster = graph.clusters[0]!;
    expect(cluster.title).toBe("Better Theme");
    expect(cluster.summary).toBe("summary");
    expect(graph.nodes.filter((node) => node.cluster_id === cluster.id).map((node) => node.id).sort()).toEqual(
      [a.id, b.id].sort(),
    );
  });

  test("add_to_cluster assigns existing nodes and rejects unknown clusters", () => {
    const a = store.createNode({ title: "a", body: "a", x: 0, y: 0 });
    const cluster = store.createCluster({ title: "Existing" });

    const proposal = store.createProposal({
      op: "add_to_cluster",
      reason: "belongs here",
      payload: { cluster_id: cluster.id, node_ids: [a.id, "node_missing"] },
    });
    store.approveProposal(proposal.id);
    expect(store.getGraph().nodes.find((node) => node.id === a.id)?.cluster_id).toBe(cluster.id);

    const bad = store.createProposal({
      op: "add_to_cluster",
      reason: "nope",
      payload: { cluster_id: "clu_missing", node_ids: [a.id] },
    });
    expect(() => store.approveProposal(bad.id)).toThrow(/cluster not found/);
    expect(store.getProposal(bad.id)?.status).toBe("pending");
    expect(store.getGraph().edges).toEqual([]);
  });

  test("reorg_layout moves coordinates and leaves pins and proposals coherent", () => {
    const a = store.createNode({ title: "a", body: "a", x: 0, y: 0, pinned: true });
    const b = store.createNode({ title: "b", body: "b", x: 10, y: 10 });
    const proposal = store.createProposal({
      op: "reorg_layout",
      reason: "tidy the board",
      payload: {
        positions: [
          { node_id: a.id, x: 300, y: 400 },
          { node_id: b.id, x: 500, y: 600 },
          { node_id: "node_missing", x: 1, y: 1 },
        ],
      },
    });
    expect(store.getGraph().proposals).toHaveLength(1);
    store.approveProposal(proposal.id);
    const graph = store.getGraph();
    const movedA = graph.nodes.find((node) => node.id === a.id);
    const movedB = graph.nodes.find((node) => node.id === b.id);
    expect([movedA?.x, movedA?.y]).toEqual([300, 400]);
    expect([movedB?.x, movedB?.y]).toEqual([500, 600]);
    expect(movedA?.pinned).toBe(true);
    expect(store.getGraph().proposals).toEqual([]);
  });

  test("rejectProposal marks rejected and hides it from the pending queue", () => {
    const proposal = store.createProposal({ op: "create_cluster", reason: "no", payload: { title: "X" } });
    const rejected = store.rejectProposal(proposal.id);
    expect(rejected?.status).toBe("rejected");
    expect(store.getGraph().proposals).toEqual([]);
    expect(store.rejectProposal("prop_missing")).toBeNull();
  });
});

describe("MindStore theme tags", () => {
  test("migrates a legacy DB missing themes_json and keeps existing rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "mind-legacy-db-"));
    const dbPath = join(dir, "mind.db");
    try {
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE nodes (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          cluster_id TEXT,
          x REAL NOT NULL DEFAULT 0,
          y REAL NOT NULL DEFAULT 0,
          pinned INTEGER NOT NULL DEFAULT 0,
          capture_ids_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_revisited_at TEXT NOT NULL,
          meta_json TEXT NOT NULL DEFAULT '{}'
        );
      `);
      legacy.run(
        "INSERT INTO nodes (id, title, body, x, y, created_at, updated_at, last_revisited_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ["node_legacy", "Legacy idea", "legacy body", 10, 20, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"],
      );
      legacy.close();

      const store = new MindStore(dbPath);
      try {
        const legacyNode = store.getGraph().nodes.find((node) => node.id === "node_legacy");
        expect(legacyNode?.title).toBe("Legacy idea");
        expect(legacyNode?.themes).toEqual([]);

        const themed = store.createNode({
          title: "Themed idea",
          body: "themed body",
          themes: [" Design ", "DESIGN", ""],
          x: 0,
          y: 0,
        });
        expect(themed.themes).toEqual(["Design"]);

        const updated = store.updateNode(themed.id, { themes: ["Craft", "craft", " Make "] });
        expect(updated?.themes).toEqual(["Craft", "Make"]);
        expect(store.getGraph().nodes.find((node) => node.id === themed.id)?.themes).toEqual(["Craft", "Make"]);
      } finally {
        store.close();
      }

      const reopened = new MindStore(dbPath);
      try {
        const persisted = reopened.getGraph().nodes.find((node) => node.title === "Themed idea");
        expect(persisted?.themes).toEqual(["Craft", "Make"]);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("restoreSnapshot defaults missing themes to [] for legacy snapshot blobs", () => {
    const dir = mkdtempSync(join(tmpdir(), "mind-legacy-snap-"));
    const dbPath = join(dir, "mind.db");
    try {
      const store = new MindStore(dbPath);
      let snapshotId: string;
      try {
        store.createNode({ title: "Original", body: "original body", themes: ["Old"], x: 1, y: 2 });
        snapshotId = store.writeSnapshot("user", "themed baseline").id;
      } finally {
        store.close();
      }

      const raw = new Database(dbPath);
      try {
        const row = raw.query("SELECT state_blob FROM snapshots WHERE id = ?").get(snapshotId) as {
          state_blob: string;
        };
        const state = JSON.parse(row.state_blob) as { nodes: Array<Record<string, unknown>> };
        for (const node of state.nodes) {
          delete node.themes;
          delete node.kind;
          delete node.source;
        }
        raw.run("UPDATE snapshots SET state_blob = ? WHERE id = ?", [JSON.stringify(state), snapshotId]);
      } finally {
        raw.close();
      }

      const reopened = new MindStore(dbPath);
      try {
        reopened.restoreSnapshot(snapshotId);
        const restored = reopened.getGraph().nodes.find((node) => node.title === "Original");
        expect(restored?.themes).toEqual([]);
        expect(restored?.kind).toBe("idea");
        expect(restored?.source).toBeNull();
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("migrates pre-source DBs additively and persists source nodes", () => {
    const dir = mkdtempSync(join(tmpdir(), "mind-presource-db-"));
    const dbPath = join(dir, "mind.db");
    try {
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE nodes (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          cluster_id TEXT,
          themes_json TEXT NOT NULL DEFAULT '[]',
          x REAL NOT NULL DEFAULT 0,
          y REAL NOT NULL DEFAULT 0,
          pinned INTEGER NOT NULL DEFAULT 0,
          capture_ids_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_revisited_at TEXT NOT NULL,
          meta_json TEXT NOT NULL DEFAULT '{}'
        );
      `);
      legacy.run(
        "INSERT INTO nodes (id, title, body, themes_json, x, y, created_at, updated_at, last_revisited_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          "node_legacy",
          "Legacy idea",
          "legacy body",
          '["Legacy"]',
          10,
          20,
          "2026-01-01T00:00:00.000Z",
          "2026-01-01T00:00:00.000Z",
          "2026-01-01T00:00:00.000Z",
        ],
      );
      legacy.close();

      const store = new MindStore(dbPath);
      try {
        const legacyNode = store.getGraph().nodes.find((node) => node.id === "node_legacy");
        expect(legacyNode?.title).toBe("Legacy idea");
        expect(legacyNode?.themes).toEqual(["Legacy"]);
        expect(legacyNode?.kind).toBe("idea");
        expect(legacyNode?.source).toBeNull();

        const source = store.createNode({
          title: "URL Source",
          body: "Summary",
          kind: "source",
          source: {
            url: "https://example.com/article/",
            domain: "example.com",
            site_name: "Example",
            description: "desc",
            image_url: "https://example.com/img.png",
            favicon_url: "https://example.com/favicon.ico",
            extracted_text: "readable text",
            fetched_at: "2026-01-02T00:00:00.000Z",
            fetch_error: null,
          },
          x: 0,
          y: 0,
        });
        expect(source.kind).toBe("source");
        expect(source.source?.url).toBe("https://example.com/article/");

        const loaded = store.getGraph().nodes.find((node) => node.id === source.id);
        expect(loaded?.kind).toBe("source");
        expect(loaded?.source?.extracted_text).toBe("readable text");
      } finally {
        store.close();
      }

      const reopened = new MindStore(dbPath);
      try {
        const persisted = reopened.getGraph().nodes.find((node) => node.kind === "source");
        expect(persisted?.source?.domain).toBe("example.com");
        expect(persisted?.source?.fetch_error).toBeNull();
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MindStore source dedupe", () => {
  test("findActiveSourceByUrl normalizes trailing slash, hash, and host/scheme case", () => {
    const store = new MindStore(":memory:");
    try {
      const source = store.createNode({
        title: "Example Article",
        body: "body",
        kind: "source",
        source: {
          url: "https://example.com/Path/",
          domain: "example.com",
          site_name: null,
          description: null,
          image_url: null,
          favicon_url: null,
          extracted_text: null,
          fetched_at: "2026-01-01T00:00:00.000Z",
          fetch_error: null,
        },
        x: 0,
        y: 0,
      });

      expect(store.findActiveSourceByUrl("https://EXAMPLE.com/Path")?.id).toBe(source.id);
      expect(store.findActiveSourceByUrl("HTTPS://example.com/Path/#section")?.id).toBe(source.id);
      expect(store.findActiveSourceByUrl("https://example.com/other")).toBeNull();
      expect(store.findActiveSourceByUrl("https://example.com/Path?x=1")).toBeNull();

      const rootSource = store.createNode({
        title: "Root",
        body: "root",
        kind: "source",
        source: {
          url: "https://root.example/",
          domain: "root.example",
          site_name: null,
          description: null,
          image_url: null,
          favicon_url: null,
          extracted_text: null,
          fetched_at: "2026-01-01T00:00:00.000Z",
          fetch_error: null,
        },
        x: 100,
        y: 0,
      });
      expect(store.findActiveSourceByUrl("https://root.example")?.id).toBe(rootSource.id);

      store.archiveNode(source.id);
      expect(store.findActiveSourceByUrl("https://example.com/Path")).toBeNull();
    } finally {
      store.close();
    }
  });
});

describe("MindStore snapshots", () => {
  test("writes snapshot files atomically to backupDir", () => {
    const base = mkdtempSync(join(tmpdir(), "mind-snap-"));
    const store = new MindStore(":memory:", { backupDir: base });
    try {
      store.createNode({ title: "kept", body: "body", x: 0, y: 0 });
      const snapshot = store.writeSnapshot("user", "before changes");

      const snapshotFile = join(base, "snapshots", `${snapshot.id}.json`);
      const latestFile = join(base, "latest.json");
      expect(existsSync(snapshotFile)).toBe(true);
      expect(existsSync(latestFile)).toBe(true);
      expect(existsSync(`${snapshotFile}.tmp`)).toBe(false);

      const parsed = JSON.parse(readFileSync(latestFile, "utf8")) as {
        nodes: Array<{ title: string }>;
      };
      expect(parsed.nodes).toHaveLength(1);
      expect(parsed.nodes[0]?.title).toBe("kept");
      expect(readFileSync(snapshotFile, "utf8")).toBe(readFileSync(latestFile, "utf8"));
    } finally {
      store.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("restoreSnapshot transactionally rolls every table back and records a new snapshot", () => {
    const store = new MindStore(":memory:");
    try {
      const capture = store.createCapture({ text: "original", source: "web" });
      const cluster = store.createCluster({ title: "Original Cluster" });
      const node = store.createNode({
        title: "Original",
        body: "original body",
        cluster_id: cluster.id,
        x: 1,
        y: 2,
        capture_ids: [capture.id],
        meta: { keep: true },
      });
      const other = store.createNode({ title: "Other", body: "other", x: 3, y: 4 });
      store.createEdge({ from_node_id: node.id, to_node_id: other.id, relation: "supports", reason: "r" });
      store.createProposal({ op: "create_cluster", reason: "pending", payload: { title: "P" } });

      const before = store.getExportJson();
      const firstSnapshot = store.writeSnapshot("user", "before mutation");

      // Mutate every table.
      store.updateNode(node.id, { title: "Changed", body: "changed body", cluster_id: null, meta: {} });
      store.archiveNode(other.id);
      store.deleteEdge(store.getGraph(true).edges[0]!.id);
      store.updateCluster(cluster.id, { title: "Changed Cluster", status: "archived" });
      store.createCapture({ text: "later capture", source: "phone" });
      const pending = store.getGraph().proposals[0]!;
      store.rejectProposal(pending.id);

      const restoredSnapshot = store.restoreSnapshot(firstSnapshot.id);
      expect(restoredSnapshot.actor).toBe("user");
      expect(restoredSnapshot.summary).toBe(`Restored snapshot ${firstSnapshot.id}`);

      const after = store.getExportJson();
      expect(after.captures).toEqual(before.captures);
      expect(after.clusters).toEqual(before.clusters);
      expect(after.nodes).toEqual(before.nodes);
      expect(after.edges).toEqual(before.edges);
      expect(after.proposals).toEqual(before.proposals);
      expect(after.tasks).toEqual(before.tasks);
      expect(after.insights).toEqual(before.insights);

      const graph = store.getGraph();
      expect(graph.nodes.map((item) => item.title).sort()).toEqual(["Original", "Other"]);
      expect(graph.clusters.map((item) => item.title)).toEqual(["Original Cluster"]);
      expect(graph.edges).toHaveLength(1);
      expect(graph.proposals).toHaveLength(1);
      expect(graph.snapshots.some((snapshot) => snapshot.id === restoredSnapshot.id)).toBe(true);

      expect(() => store.restoreSnapshot("snap_missing")).toThrow(/Snapshot not found/);
    } finally {
      store.close();
    }
  });

  test("getSnapshotDetail parses state blobs and normalizes legacy snapshots", () => {
    const dir = mkdtempSync(join(tmpdir(), "mind-snapshot-detail-"));
    const dbPath = join(dir, "mind.db");
    try {
      const store = new MindStore(dbPath);
      let snapshotId: string;
      try {
        store.createNode({ title: "Legacy idea", body: "legacy body", themes: ["Old"], x: 1, y: 2 });
        snapshotId = store.writeSnapshot("llm_auto_add", "legacy detail baseline").id;
      } finally {
        store.close();
      }

      const raw = new Database(dbPath);
      try {
        const row = raw.query("SELECT state_blob FROM snapshots WHERE id = ?").get(snapshotId) as {
          state_blob: string;
        };
        const state = JSON.parse(row.state_blob) as {
          nodes: Array<Record<string, unknown>>;
          tasks?: unknown;
        };
        for (const node of state.nodes) {
          delete node.themes;
          delete node.kind;
          delete node.source;
        }
        delete state.tasks;
        raw.run("UPDATE snapshots SET state_blob = ? WHERE id = ?", [JSON.stringify(state), snapshotId]);
      } finally {
        raw.close();
      }

      const reopened = new MindStore(dbPath);
      try {
        const detail = reopened.getSnapshotDetail(snapshotId);
        expect(detail).not.toBeNull();
        expect(detail?.snapshot.summary).toBe("legacy detail baseline");
        expect(detail?.snapshot.actor).toBe("llm_auto_add");
        expect(detail?.state.nodes[0]?.title).toBe("Legacy idea");
        expect(detail?.state.nodes[0]?.kind).toBe("idea");
        expect(detail?.state.nodes[0]?.themes).toEqual([]);
        expect(detail?.state.nodes[0]?.source).toBeNull();
        expect(detail?.state.tasks).toEqual([]);
        expect(detail?.state.insights).toEqual([]);
        expect(detail?.state.suggestions).toEqual([]);
        expect(reopened.getSnapshotDetail("snap_missing")).toBeNull();
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("listSnapshots returns newest first and honors the limit", () => {
    const store = new MindStore(":memory:");
    vi.useFakeTimers();
    try {
      const snapshots: ReturnType<MindStore["writeSnapshot"]>[] = [];
      for (let index = 0; index < 3; index += 1) {
        setSystemTime(new Date(`2026-01-01T00:00:0${index}.000Z`));
        snapshots.push(store.writeSnapshot("llm_auto_add", `snapshot ${index}`));
      }
      const listed = store.listSnapshots();
      expect(listed).toHaveLength(3);
      expect(listed.map((item) => item.id)).toEqual([...snapshots].reverse().map((item) => item.id));
      expect(store.listSnapshots(2)).toHaveLength(2);
      expect(listed[0]?.summary).toBe("snapshot 2");
    } finally {
      setSystemTime();
      vi.useRealTimers();
      store.close();
    }
  });

  test("restoreFromBackupIfEmpty auto-restores an empty DB from latest.json and never overwrites populated DBs", () => {
    const dir = mkdtempSync(join(tmpdir(), "mind-recover-"));
    try {
      const origin = new MindStore(":memory:", { backupDir: dir });
      try {
        const cap = origin.createCapture({ text: "survive node loss", source: "web" });
        const clu = origin.createCluster({ title: "Durability" });
        origin.createNode({
          title: "Survive node loss",
          body: "Restores automatically from NAS backup",
          cluster_id: clu.id,
          themes: ["Infra"],
          x: 42,
          y: 84,
          capture_ids: [cap.id],
        });
        origin.writeSnapshot("user", "saved");
      } finally {
        origin.close();
      }

      const fresh = new MindStore(":memory:", { backupDir: dir });
      try {
        const recovered = fresh.restoreFromBackupIfEmpty();
        expect(recovered).toEqual({ restored: true, nodes: 1, captures: 1 });
        expect(fresh.getGraph().nodes[0]?.title).toBe("Survive node loss");
        expect(fresh.getGraph().nodes[0]?.themes).toEqual(["Infra"]);
        expect(fresh.getGraph().clusters[0]?.title).toBe("Durability");

        // Second call on a populated DB is a no-op and preserves newer data.
        fresh.createNode({ title: "Newer thought", body: "keep me", x: 100, y: 100 });
        const second = fresh.restoreFromBackupIfEmpty();
        expect(second.restored).toBe(false);
        expect(fresh.getGraph().nodes).toHaveLength(2);
      } finally {
        fresh.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("writeSqliteBackup writes a valid openable SQLite snapshot to latest and daily paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "mind-sqlite-bak-"));
    try {
      const store = new MindStore(":memory:", { backupDir: dir });
      try {
        store.createNode({ title: "Persisted in binary backup", body: "body", x: 1, y: 2 });
        const dest = store.writeSqliteBackup();
        expect(dest).toBe(join(dir, "mind-latest.db"));
        expect(existsSync(join(dir, "mind-latest.db"))).toBe(true);
        const dayStamp = new Date().toISOString().slice(0, 10);
        expect(existsSync(join(dir, "daily", `mind-${dayStamp}.db`))).toBe(true);

        const verifyStore = new MindStore(join(dir, "mind-latest.db"));
        try {
          expect(verifyStore.getGraph().nodes.map((n) => n.title)).toEqual(["Persisted in binary backup"]);
        } finally {
          verifyStore.close();
        }
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MindStore tasks and source read", () => {
  test("task CRUD trims titles, dedupes links, tracks timestamps, orders graph tasks, and filters", () => {
    const store = new MindStore(":memory:");
    vi.useFakeTimers();
    try {
      setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const a = store.createNode({ title: "A", body: "a", x: 0, y: 0 });
      const b = store.createNode({ title: "B", body: "b", x: 10, y: 0 });
      const task = store.createTask({
        title: "  Ship it  ",
        due_date: "2026-01-03",
        linked_node_ids: [a.id, a.id, "node_missing", b.id],
      });
      expect(task.title).toBe("Ship it");
      expect(task.status).toBe("todo");
      expect(task.due_date).toBe("2026-01-03");
      expect(task.linked_node_ids).toEqual([a.id, b.id]);
      expect(task.completed_at).toBeNull();
      expect(task.deleted_at).toBeNull();
      expect(task.created_at).toBe("2026-01-01T00:00:00.000Z");
      expect(store.getTask(task.id)).toEqual(task);
      expect(store.getTask("task_missing")).toBeNull();
      expect(() => store.createTask({ title: "   " })).toThrow(/empty/i);

      setSystemTime(new Date("2026-01-01T01:00:00.000Z"));
      const done = store.updateTask(task.id, { status: "done" });
      expect(done?.status).toBe("done");
      expect(done?.completed_at).toBe("2026-01-01T01:00:00.000Z");
      expect(done?.deleted_at).toBeNull();
      expect(done?.updated_at).toBe("2026-01-01T01:00:00.000Z");

      setSystemTime(new Date("2026-01-01T02:00:00.000Z"));
      const reopened = store.updateTask(task.id, { status: "todo" });
      expect(reopened?.completed_at).toBeNull();
      expect(reopened?.deleted_at).toBeNull();

      setSystemTime(new Date("2026-01-01T03:00:00.000Z"));
      const deleted = store.updateTask(task.id, {
        status: "deleted",
        title: "  Ship it edited  ",
        due_date: null,
        linked_node_ids: [b.id, b.id],
      });
      expect(deleted?.title).toBe("Ship it edited");
      expect(deleted?.due_date).toBeNull();
      expect(deleted?.linked_node_ids).toEqual([b.id]);
      expect(deleted?.deleted_at).toBe("2026-01-01T03:00:00.000Z");
      expect(deleted?.completed_at).toBeNull();

      setSystemTime(new Date("2026-01-01T04:00:00.000Z"));
      const restored = store.updateTask(task.id, { status: "todo" });
      expect(restored?.deleted_at).toBeNull();
      expect(restored?.completed_at).toBeNull();

      setSystemTime(new Date("2026-01-01T05:00:00.000Z"));
      const softDeleted = store.softDeleteTask(task.id);
      expect(softDeleted?.status).toBe("deleted");
      expect(softDeleted?.deleted_at).toBe("2026-01-01T05:00:00.000Z");
      expect(store.softDeleteTask("task_missing")).toBeNull();
      expect(() => store.updateTask(task.id, { title: "   " })).toThrow(/empty/i);

      setSystemTime(new Date("2026-01-01T06:00:00.000Z"));
      const todoTask = store.createTask({ title: "Todo task", linked_node_ids: [a.id] });
      setSystemTime(new Date("2026-01-01T07:00:00.000Z"));
      const doneTask = store.createTask({ title: "Done task" });
      store.updateTask(doneTask.id, { status: "done" });
      setSystemTime(new Date("2026-01-01T08:00:00.000Z"));
      const deletedTask = store.createTask({ title: "Deleted task" });
      store.softDeleteTask(deletedTask.id);

      const tasks = store.getGraph().tasks;
      expect(tasks.map((item) => item.id)).toEqual([todoTask.id, doneTask.id, deletedTask.id, task.id]);
      expect(tasks.map((item) => item.status)).toEqual(["todo", "done", "deleted", "deleted"]);
      expect(store.listTasksFiltered({ status: "deleted" }).map((item) => item.id)).toEqual([
        deletedTask.id,
        task.id,
      ]);
      expect(store.listTasksFiltered({ status: "done" }).map((item) => item.id)).toEqual([doneTask.id]);
      expect(store.listTasksFiltered({ nodeId: a.id }).map((item) => item.id)).toEqual([todoTask.id]);
      expect(store.listTasksFiltered({ status: "done", nodeId: b.id })).toEqual([]);
    } finally {
      setSystemTime();
      vi.useRealTimers();
      store.close();
    }
  });

  test("merge_nodes repoints task links from absorbed nodes to survivor without duplicates", () => {
    const store = new MindStore(":memory:");
    try {
      const a = store.createNode({ title: "A", body: "a", x: 0, y: 0 });
      const b = store.createNode({ title: "B", body: "b", x: 10, y: 0 });
      const c = store.createNode({ title: "C", body: "c", x: 20, y: 0 });

      const bothLinks = store.createTask({ title: "Both", linked_node_ids: [a.id, b.id, c.id] });
      const absorbedOnly = store.createTask({ title: "Absorbed", linked_node_ids: [b.id] });
      const unrelated = store.createTask({ title: "Unrelated", linked_node_ids: [c.id] });

      const proposal = store.createProposal({
        op: "merge_nodes",
        reason: "duplicate",
        payload: { source_node_ids: [a.id, b.id], target_title: "Merged", target_body: "merged" },
      });
      store.approveProposal(proposal.id);

      expect(store.getTask(bothLinks.id)?.linked_node_ids).toEqual([a.id, c.id]);
      expect(store.getTask(absorbedOnly.id)?.linked_node_ids).toEqual([a.id]);
      expect(store.getTask(unrelated.id)?.linked_node_ids).toEqual([c.id]);
    } finally {
      store.close();
    }
  });

  test("setNodeSourceRead toggles source.read and rejects idea nodes", () => {
    const store = new MindStore(":memory:");
    try {
      const idea = store.createNode({ title: "Idea", body: "idea", x: 0, y: 0 });
      const source = store.createNode({
        title: "Source",
        body: "source",
        kind: "source",
        source: {
          url: "https://example.com/article",
          domain: "example.com",
          site_name: null,
          description: null,
          image_url: null,
          favicon_url: null,
          extracted_text: "readable text",
          fetched_at: "2026-01-01T00:00:00.000Z",
          fetch_error: null,
        },
        x: 10,
        y: 0,
      });
      expect(source.source?.read).toBeUndefined();

      const read = store.setNodeSourceRead(source.id, true);
      expect(read?.kind).toBe("source");
      expect(read?.source?.read).toBe(true);
      expect(read?.source?.url).toBe("https://example.com/article");
      expect(read?.source?.extracted_text).toBe("readable text");
      expect(store.getGraph().nodes.find((node) => node.id === source.id)?.source?.read).toBe(true);

      const unread = store.setNodeSourceRead(source.id, false);
      expect(unread?.source?.read).toBe(false);
      expect(store.getGraph().nodes.find((node) => node.id === source.id)?.source?.read).toBe(false);

      expect(store.setNodeSourceRead("node_missing", true)).toBeNull();
      expect(() => store.setNodeSourceRead(idea.id, true)).toThrow(/not a source/i);
      expect(store.getGraph().nodes.find((node) => node.id === idea.id)?.source).toBeNull();
    } finally {
      store.close();
    }
  });

  test("snapshot restore preserves tasks and source.read, including backup auto-restore", () => {
    const dir = mkdtempSync(join(tmpdir(), "mind-task-snap-"));
    try {
      const store = new MindStore(":memory:", { backupDir: dir });
      try {
        const idea = store.createNode({ title: "Idea", body: "idea", x: 0, y: 0 });
        const source = store.createNode({
          title: "Source",
          body: "source",
          kind: "source",
          source: {
            url: "https://example.com/article",
            domain: "example.com",
            site_name: null,
            description: null,
            image_url: null,
            favicon_url: null,
            extracted_text: "text",
            fetched_at: "2026-01-01T00:00:00.000Z",
            fetch_error: null,
            read: true,
          },
          x: 10,
          y: 0,
        });
        const linked = store.createTask({
          title: "Linked task",
          due_date: "2026-01-04",
          linked_node_ids: [idea.id, source.id],
        });
        store.updateTask(linked.id, { status: "done" });
        const buried = store.createTask({ title: "Buried", linked_node_ids: [source.id] });
        store.softDeleteTask(buried.id);

        const before = store.getExportJson();
        const snapshot = store.writeSnapshot("user", "tasks baseline");

        store.updateTask(linked.id, { title: "Changed", status: "todo", linked_node_ids: [idea.id] });
        store.createTask({ title: "Added later" });
        store.setNodeSourceRead(source.id, false);

        store.restoreSnapshot(snapshot.id);
        expect(store.getExportJson().tasks).toEqual(before.tasks);
        expect(store.getExportJson().nodes).toEqual(before.nodes);
        expect(store.getGraph().tasks.find((task) => task.id === linked.id)?.status).toBe("done");
        expect(store.getGraph().nodes.find((node) => node.id === source.id)?.source?.read).toBe(true);

        const fresh = new MindStore(":memory:", { backupDir: dir });
        try {
          expect(fresh.restoreFromBackupIfEmpty().restored).toBe(true);
          expect(fresh.getExportJson().tasks).toEqual(before.tasks);
          expect(fresh.getGraph().nodes.find((node) => node.id === source.id)?.source?.read).toBe(true);
        } finally {
          fresh.close();
        }
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MindStore edge strength", () => {
  test("normalizes finite numeric strengths with rounding and clamping, defaulting invalid values to 2", () => {
    expect(normalizeEdgeStrength(1)).toBe(1);
    expect(normalizeEdgeStrength(2)).toBe(2);
    expect(normalizeEdgeStrength(3)).toBe(3);
    expect(normalizeEdgeStrength(0)).toBe(1);
    expect(normalizeEdgeStrength(-4)).toBe(1);
    expect(normalizeEdgeStrength(4)).toBe(3);
    expect(normalizeEdgeStrength(2.4)).toBe(2);
    expect(normalizeEdgeStrength(2.6)).toBe(3);
    expect(normalizeEdgeStrength(0.6)).toBe(1);
    expect(normalizeEdgeStrength(undefined)).toBe(2);
    expect(normalizeEdgeStrength(null)).toBe(2);
    expect(normalizeEdgeStrength("3")).toBe(2);
    expect(normalizeEdgeStrength(Number.NaN)).toBe(2);
    expect(normalizeEdgeStrength(Number.POSITIVE_INFINITY)).toBe(2);
  });

  test("migrates a legacy edges table additively with strength defaulting to 2", () => {
    const dir = mkdtempSync(join(tmpdir(), "mind-legacy-strength-"));
    const dbPath = join(dir, "mind.db");
    try {
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE nodes (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          kind TEXT NOT NULL DEFAULT 'idea',
          source_json TEXT,
          research_json TEXT,
          cluster_id TEXT,
          themes_json TEXT NOT NULL DEFAULT '[]',
          x REAL NOT NULL DEFAULT 0,
          y REAL NOT NULL DEFAULT 0,
          pinned INTEGER NOT NULL DEFAULT 0,
          capture_ids_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_revisited_at TEXT NOT NULL,
          meta_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE TABLE clusters (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active',
          research_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE edges (
          id TEXT PRIMARY KEY,
          from_node_id TEXT NOT NULL,
          to_node_id TEXT NOT NULL,
          relation TEXT NOT NULL,
          reason TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active',
          created_at TEXT NOT NULL
        );
      `);
      for (const id of ["node_a", "node_b"]) {
        legacy.run(
          "INSERT INTO nodes (id, title, body, x, y, created_at, updated_at, last_revisited_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [id, id, id, 0, 0, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"],
        );
      }
      legacy.run(
        "INSERT INTO edges (id, from_node_id, to_node_id, relation, reason, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
          "edge_legacy",
          "node_a",
          "node_b",
          "supports",
          "legacy edge",
          "active",
          "2026-01-01T00:00:00.000Z",
        ],
      );
      legacy.close();

      const store = new MindStore(dbPath);
      try {
        const legacyEdge = store.getGraph().edges.find((edge) => edge.id === "edge_legacy");
        expect(legacyEdge?.strength).toBe(2);

        const upgraded = store.createEdge({
          from_node_id: "node_a",
          to_node_id: "node_b",
          relation: "supports",
          strength: 3,
        });
        expect(upgraded.id).toBe("edge_legacy");
        expect(upgraded.strength).toBe(3);
        expect(store.getGraph().edges.find((edge) => edge.id === "edge_legacy")?.strength).toBe(3);
      } finally {
        store.close();
      }

      const raw = new Database(dbPath);
      try {
        const edgeColumns = raw.query("PRAGMA table_info(edges)").all() as Array<{ name: string }>;
        expect(edgeColumns.some((column) => column.name === "strength")).toBe(true);
      } finally {
        raw.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("createEdge deduplicates by pair+relation and only upgrades strength when explicitly higher", () => {
    const store = new MindStore(":memory:");
    try {
      const a = store.createNode({ title: "a", body: "a", x: 0, y: 0 });
      const b = store.createNode({ title: "b", body: "b", x: 0, y: 0 });

      const created = store.createEdge({ from_node_id: a.id, to_node_id: b.id, relation: "supports" });
      expect(created.strength).toBe(2);

      const lower = store.createEdge({
        from_node_id: a.id,
        to_node_id: b.id,
        relation: "supports",
        strength: 1,
      });
      expect(lower.id).toBe(created.id);
      expect(lower.strength).toBe(2);

      const higher = store.createEdge({
        from_node_id: a.id,
        to_node_id: b.id,
        relation: "supports",
        strength: 3,
      });
      expect(higher.id).toBe(created.id);
      expect(higher.strength).toBe(3);

      const omitted = store.createEdge({ from_node_id: a.id, to_node_id: b.id, relation: "supports" });
      expect(omitted.strength).toBe(3);

      const explicitLower = store.createEdge({
        from_node_id: a.id,
        to_node_id: b.id,
        relation: "supports",
        strength: 2,
      });
      expect(explicitLower.strength).toBe(3);

      expect(store.getGraph().edges).toHaveLength(1);
      expect(store.getGraph().edges[0]?.strength).toBe(3);
    } finally {
      store.close();
    }
  });

  test("updateEdge updates strength, relation, and reason for active edges and rejects unknown edges", () => {
    const store = new MindStore(":memory:");
    try {
      const a = store.createNode({ title: "a", body: "a", x: 0, y: 0 });
      const b = store.createNode({ title: "b", body: "b", x: 0, y: 0 });
      const edge = store.createEdge({
        from_node_id: a.id,
        to_node_id: b.id,
        relation: "supports",
        reason: "original",
        strength: 1,
      });

      const updated = store.updateEdge(edge.id, {
        strength: 3,
        relation: "combines_with",
        reason: "updated reason",
      });
      expect(updated?.id).toBe(edge.id);
      expect(updated?.strength).toBe(3);
      expect(updated?.relation).toBe("combines_with");
      expect(updated?.reason).toBe("updated reason");

      const persisted = store.getGraph().edges.find((item) => item.id === edge.id);
      expect(persisted?.strength).toBe(3);
      expect(persisted?.relation).toBe("combines_with");
      expect(persisted?.reason).toBe("updated reason");

      const partial = store.updateEdge(edge.id, { strength: 2 });
      expect(partial?.strength).toBe(2);
      expect(partial?.relation).toBe("combines_with");
      expect(partial?.reason).toBe("updated reason");

      expect(store.updateEdge("edge_missing", { strength: 3 })).toBeNull();
      expect(() => store.updateEdge(edge.id, { relation: "bogus" as EdgeRelation })).toThrow(
        /Unknown edge relation/,
      );
    } finally {
      store.close();
    }
  });

  test("snapshots preserve edge strength on restore and default legacy snapshot edges to 2", () => {
    const dir = mkdtempSync(join(tmpdir(), "mind-edge-strength-snap-"));
    const dbPath = join(dir, "mind.db");
    try {
      let snapshotId = "";
      const store = new MindStore(dbPath);
      try {
        const a = store.createNode({ title: "a", body: "a", x: 0, y: 0 });
        const b = store.createNode({ title: "b", body: "b", x: 0, y: 0 });
        const edge = store.createEdge({
          from_node_id: a.id,
          to_node_id: b.id,
          relation: "supports",
          strength: 3,
        });
        snapshotId = store.writeSnapshot("user", "strength baseline").id;
        expect(store.getSnapshotDetail(snapshotId)?.state.edges[0]?.strength).toBe(3);

        store.updateEdge(edge.id, { strength: 1, relation: "manual", reason: "weakened" });
        store.restoreSnapshot(snapshotId);
        const restoredEdge = store.getGraph().edges.find((item) => item.id === edge.id);
        expect(restoredEdge?.strength).toBe(3);
        expect(restoredEdge?.relation).toBe("supports");
      } finally {
        store.close();
      }

      const raw = new Database(dbPath);
      try {
        const row = raw.query("SELECT state_blob FROM snapshots WHERE id = ?").get(snapshotId) as {
          state_blob: string;
        };
        const state = JSON.parse(row.state_blob) as { edges: Array<Record<string, unknown>> };
        for (const edge of state.edges) delete edge.strength;
        raw.run("UPDATE snapshots SET state_blob = ? WHERE id = ?", [JSON.stringify(state), snapshotId]);
      } finally {
        raw.close();
      }

      const reopened = new MindStore(dbPath);
      try {
        const detail = reopened.getSnapshotDetail(snapshotId);
        expect(detail?.state.edges[0]?.strength).toBe(2);
        reopened.restoreSnapshot(snapshotId);
        expect(reopened.getGraph().edges[0]?.strength).toBe(2);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("merge_nodes preserves edge strength when repointing absorbed edges and keeps the strongest duplicate", () => {
    const store = new MindStore(":memory:");
    try {
      const a = store.createNode({ title: "A", body: "a", x: 0, y: 0 });
      const b = store.createNode({ title: "B", body: "b", x: 10, y: 0 });
      const c = store.createNode({ title: "C", body: "c", x: 20, y: 0 });

      store.createEdge({ from_node_id: a.id, to_node_id: c.id, relation: "supports", strength: 1 });
      store.createEdge({ from_node_id: b.id, to_node_id: c.id, relation: "supports", strength: 3 });
      store.createEdge({ from_node_id: b.id, to_node_id: c.id, relation: "same_pattern", strength: 3 });

      const proposal = store.createProposal({
        op: "merge_nodes",
        reason: "duplicate",
        payload: { source_node_ids: [a.id, b.id], target_title: "Merged", target_body: "merged" },
      });
      store.approveProposal(proposal.id);

      const edges = store.getGraph().edges.filter((edge) => edge.from_node_id === a.id && edge.to_node_id === c.id);
      const supportsEdge = edges.find((edge) => edge.relation === "supports");
      const samePatternEdge = edges.find((edge) => edge.relation === "same_pattern");
      expect(edges).toHaveLength(2);
      expect(supportsEdge?.strength).toBe(3);
      expect(samePatternEdge?.strength).toBe(3);
    } finally {
      store.close();
    }
  });
});

describe("MindStore insights", () => {
  test("create/update/dismiss trims fields and validates narrative, nodes, status, origin, and promoted links", () => {
    const store = new MindStore(":memory:");
    vi.useFakeTimers();
    try {
      setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const a = store.createNode({ title: "A", body: "a", x: 0, y: 0 });
      const b = store.createNode({ title: "B", body: "b", x: 10, y: 0 });
      const c = store.createNode({ title: "C", body: "c", x: 20, y: 0 });

      const insight = store.createInsight({
        title: "  Original title  ",
        narrative: "  Original narrative  ",
        hypothesis: "  Possibly due to  ",
        node_ids: [a.id, a.id, "node_missing", b.id],
        promoted_node_id: a.id,
      });
      expect(insight.id.startsWith("ins_")).toBe(true);
      expect(insight.title).toBe("Original title");
      expect(insight.narrative).toBe("Original narrative");
      expect(insight.hypothesis).toBe("Possibly due to");
      expect(insight.node_ids).toEqual([a.id, b.id]);
      expect(insight.status).toBe("saved");
      expect(insight.origin).toBe("user");
      expect(insight.promoted_node_id).toBe(a.id);
      expect(insight.created_at).toBe("2026-01-01T00:00:00.000Z");
      expect(insight.updated_at).toBe("2026-01-01T00:00:00.000Z");
      expect(store.getInsight(insight.id)).toEqual(insight);
      expect(store.getInsight("ins_missing")).toBeNull();

      expect(() => store.createInsight({ narrative: "   ", node_ids: [a.id, b.id] })).toThrow(
        "Insight narrative must not be empty",
      );
      expect(() => store.createInsight({ narrative: "ok", node_ids: [a.id] })).toThrow(
        "Insight requires at least two existing nodes",
      );
      expect(() => store.createInsight({ narrative: "ok", node_ids: [a.id, a.id, "node_missing"] })).toThrow(
        "Insight requires at least two existing nodes",
      );
      expect(() =>
        store.createInsight({ narrative: "ok", node_ids: [a.id, b.id], promoted_node_id: "node_missing" }),
      ).toThrow(/Node not found/);
      expect(() =>
        store.createInsight({ narrative: "ok", node_ids: [a.id, b.id], status: "bogus" as InsightStatus }),
      ).toThrow(/Unknown insight status/);
      expect(() =>
        store.createInsight({ narrative: "ok", node_ids: [a.id, b.id], origin: "bogus" as InsightOrigin }),
      ).toThrow(/Unknown insight origin/);

      setSystemTime(new Date("2026-01-01T01:00:00.000Z"));
      const updated = store.updateInsight(insight.id, {
        title: "  Updated title  ",
        narrative: "  Updated narrative  ",
        hypothesis: "  Updated hypothesis  ",
        node_ids: [c.id, b.id, c.id, "node_missing"],
        status: "suggested",
        promoted_node_id: null,
      });
      expect(updated).not.toBeNull();
      expect(updated?.title).toBe("Updated title");
      expect(updated?.narrative).toBe("Updated narrative");
      expect(updated?.hypothesis).toBe("Updated hypothesis");
      expect(updated?.node_ids).toEqual([c.id, b.id]);
      expect(updated?.status).toBe("suggested");
      expect(updated?.promoted_node_id).toBeNull();
      expect(updated?.created_at).toBe("2026-01-01T00:00:00.000Z");
      expect(updated?.updated_at).toBe("2026-01-01T01:00:00.000Z");
      expect(store.getInsight(insight.id)).toEqual(updated);

      expect(() => store.updateInsight(insight.id, { narrative: "   " })).toThrow(
        "Insight narrative must not be empty",
      );
      expect(() => store.updateInsight(insight.id, { node_ids: [a.id] })).toThrow(
        "Insight requires at least two existing nodes",
      );
      expect(() => store.updateInsight(insight.id, { status: "bogus" as InsightStatus })).toThrow(
        /Unknown insight status/,
      );
      expect(() => store.updateInsight(insight.id, { promoted_node_id: "node_missing" })).toThrow(/Node not found/);
      expect(store.updateInsight("ins_missing", { title: "x" })).toBeNull();

      setSystemTime(new Date("2026-01-01T02:00:00.000Z"));
      const dismissed = store.dismissInsight(insight.id);
      expect(dismissed?.status).toBe("dismissed");
      expect(dismissed?.updated_at).toBe("2026-01-01T02:00:00.000Z");
      expect(store.dismissInsight("ins_missing")).toBeNull();
      expect(store.getInsight(insight.id)?.status).toBe("dismissed");
    } finally {
      setSystemTime();
      vi.useRealTimers();
      store.close();
    }
  });

  test("orders saved before suggested before dismissed, filters by status/nodeId, and hides dismissed from default graph", () => {
    const store = new MindStore(":memory:");
    vi.useFakeTimers();
    try {
      const a = store.createNode({ title: "A", body: "a", x: 0, y: 0 });
      const b = store.createNode({ title: "B", body: "b", x: 10, y: 0 });
      const c = store.createNode({ title: "C", body: "c", x: 20, y: 0 });

      setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const savedOld = store.createInsight({ title: "Saved old", narrative: "n", node_ids: [a.id, b.id] });
      setSystemTime(new Date("2026-01-01T00:01:00.000Z"));
      const suggested = store.createInsight({
        title: "Suggested",
        narrative: "n",
        node_ids: [b.id, c.id],
        status: "suggested",
        origin: "ai",
      });
      setSystemTime(new Date("2026-01-01T00:02:00.000Z"));
      const dismissed = store.createInsight({
        title: "Dismissed",
        narrative: "n",
        node_ids: [a.id, c.id],
        status: "dismissed",
        origin: "ai",
      });
      setSystemTime(new Date("2026-01-01T00:03:00.000Z"));
      const savedNew = store.createInsight({ title: "Saved new", narrative: "n", node_ids: [a.id, c.id] });

      const all = store.listInsightsFiltered({ includeDismissed: true });
      expect(all.map((insight) => insight.id)).toEqual([savedNew.id, savedOld.id, suggested.id, dismissed.id]);
      expect(store.getGraph().insights.map((insight) => insight.id)).toEqual([
        savedNew.id,
        savedOld.id,
        suggested.id,
      ]);
      expect(store.getGraph(true).insights.map((insight) => insight.id)).toEqual([
        savedNew.id,
        savedOld.id,
        suggested.id,
        dismissed.id,
      ]);
      expect(store.listInsightsFiltered().map((insight) => insight.id)).toEqual([
        savedNew.id,
        savedOld.id,
        suggested.id,
      ]);
      expect(store.listInsightsFiltered({ status: "dismissed" }).map((insight) => insight.id)).toEqual([
        dismissed.id,
      ]);
      expect(store.listInsightsFiltered({ status: "saved" }).map((insight) => insight.id)).toEqual([
        savedNew.id,
        savedOld.id,
      ]);
      expect(store.listInsightsFiltered({ nodeId: a.id }).map((insight) => insight.id)).toEqual([
        savedNew.id,
        savedOld.id,
      ]);
      expect(store.listInsightsFiltered({ nodeId: a.id, includeDismissed: true }).map((insight) => insight.id)).toEqual(
        [savedNew.id, savedOld.id, dismissed.id],
      );
      expect(store.listInsightsFiltered({ nodeId: b.id }).map((insight) => insight.id)).toEqual([
        savedOld.id,
        suggested.id,
      ]);
      expect(store.listInsightsFiltered({ status: "saved", nodeId: c.id }).map((insight) => insight.id)).toEqual([
        savedNew.id,
      ]);
      expect(store.listInsightsFiltered({ status: "suggested", nodeId: a.id })).toEqual([]);
    } finally {
      setSystemTime();
      vi.useRealTimers();
      store.close();
    }
  });

  test("merge_nodes repoints insight chains and promoted nodes without duplicates", () => {
    const store = new MindStore(":memory:");
    try {
      const a = store.createNode({ title: "A", body: "a", x: 0, y: 0 });
      const b = store.createNode({ title: "B", body: "b", x: 10, y: 0 });
      const c = store.createNode({ title: "C", body: "c", x: 20, y: 0 });

      const mixed = store.createInsight({
        title: "Mixed chain",
        narrative: "n",
        node_ids: [a.id, b.id, c.id],
        promoted_node_id: b.id,
      });
      const absorbedOnly = store.createInsight({
        title: "Absorbed chain",
        narrative: "n",
        node_ids: [b.id, c.id],
        promoted_node_id: b.id,
      });
      const survivorOnly = store.createInsight({
        title: "Survivor chain",
        narrative: "n",
        node_ids: [a.id, c.id],
        promoted_node_id: a.id,
      });

      const proposal = store.createProposal({
        op: "merge_nodes",
        reason: "duplicate",
        payload: { source_node_ids: [a.id, b.id], target_title: "Merged", target_body: "merged" },
      });
      store.approveProposal(proposal.id);

      expect(store.getInsight(mixed.id)?.node_ids).toEqual([a.id, c.id]);
      expect(store.getInsight(mixed.id)?.promoted_node_id).toBe(a.id);
      expect(store.getInsight(absorbedOnly.id)?.node_ids).toEqual([a.id, c.id]);
      expect(store.getInsight(absorbedOnly.id)?.promoted_node_id).toBe(a.id);
      expect(store.getInsight(survivorOnly.id)?.node_ids).toEqual([a.id, c.id]);
      expect(store.getInsight(survivorOnly.id)?.promoted_node_id).toBe(a.id);
    } finally {
      store.close();
    }
  });

  test("snapshots preserve insights, backup auto-restore recovers them, and legacy snapshots normalize to []", () => {
    const dir = mkdtempSync(join(tmpdir(), "mind-insight-snap-"));
    const dbPath = join(dir, "mind.db");
    const backupDir = join(dir, "backup");
    try {
      let snapshotId = "";
      const store = new MindStore(dbPath, { backupDir });
      try {
        const a = store.createNode({ title: "A", body: "a", x: 0, y: 0 });
        const b = store.createNode({ title: "B", body: "b", x: 10, y: 0 });
        const insight = store.createInsight({
          title: "Original insight",
          narrative: "Original narrative",
          hypothesis: "Possibly due to",
          node_ids: [a.id, b.id],
          status: "suggested",
          origin: "ai",
        });
        const baseline = store.writeSnapshot("user", "insight baseline");
        snapshotId = baseline.id;
        const before = store.getExportJson();
        expect(before.insights).toEqual([insight]);

        store.updateInsight(insight.id, { title: "Changed", narrative: "Changed narrative", status: "dismissed" });
        const added = store.createInsight({ title: "Added", narrative: "Added narrative", node_ids: [a.id, b.id] });
        expect(store.getExportJson().insights.some((item) => item.id === added.id)).toBe(true);

        store.restoreSnapshot(baseline.id);
        const after = store.getExportJson();
        expect(after.insights).toEqual(before.insights);
        expect(store.getInsight(added.id)).toBeNull();
        expect(store.getInsight(insight.id)).toEqual(insight);
        const detail = store.getSnapshotDetail(baseline.id);
        expect(detail?.state.insights).toEqual(before.insights);

        const fresh = new MindStore(":memory:", { backupDir });
        try {
          const recovered = fresh.restoreFromBackupIfEmpty();
          expect(recovered.restored).toBe(true);
          expect(fresh.getExportJson().insights).toEqual(before.insights);
        } finally {
          fresh.close();
        }
      } finally {
        store.close();
      }

      const raw = new Database(dbPath);
      try {
        const row = raw.query("SELECT state_blob FROM snapshots WHERE id = ?").get(snapshotId) as {
          state_blob: string;
        };
        const state = JSON.parse(row.state_blob) as { insights?: unknown };
        delete state.insights;
        raw.run("UPDATE snapshots SET state_blob = ? WHERE id = ?", [JSON.stringify(state), snapshotId]);
      } finally {
        raw.close();
      }

      const reopened = new MindStore(dbPath);
      try {
        const detail = reopened.getSnapshotDetail(snapshotId);
        expect(detail?.state.insights).toEqual([]);
        reopened.restoreSnapshot(snapshotId);
        expect(reopened.getExportJson().insights).toEqual([]);
        expect(reopened.getGraph().insights).toEqual([]);
        expect(reopened.getGraph().nodes).toHaveLength(2);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("applyStateDump clears insights and nulls promoted_node_id absent from partial dumps", () => {
    const dir = mkdtempSync(join(tmpdir(), "mind-insight-partial-"));
    const dbPath = join(dir, "mind.db");
    try {
      let snapshotId = "";
      let insightId = "";
      let keptNodeId = "";
      let expectedNodeIds: string[] = [];
      const store = new MindStore(dbPath);
      try {
        const a = store.createNode({ title: "A", body: "a", x: 0, y: 0 });
        const b = store.createNode({ title: "B", body: "b", x: 10, y: 0 });
        keptNodeId = a.id;
        expectedNodeIds = [a.id, b.id];
        const insight = store.createInsight({
          title: "Promoted insight",
          narrative: "n",
          hypothesis: "h",
          node_ids: [a.id, b.id],
          promoted_node_id: b.id,
        });
        insightId = insight.id;
        snapshotId = store.writeSnapshot("user", "partial dump baseline").id;
      } finally {
        store.close();
      }

      const raw = new Database(dbPath);
      try {
        const row = raw.query("SELECT state_blob FROM snapshots WHERE id = ?").get(snapshotId) as {
          state_blob: string;
        };
        const state = JSON.parse(row.state_blob) as { nodes: Array<{ id: string }> };
        state.nodes = state.nodes.filter((node) => node.id === keptNodeId);
        raw.run("UPDATE snapshots SET state_blob = ? WHERE id = ?", [JSON.stringify(state), snapshotId]);
      } finally {
        raw.close();
      }

      const reopened = new MindStore(dbPath);
      try {
        reopened.restoreSnapshot(snapshotId);
        const restored = reopened.getInsight(insightId);
        expect(restored).not.toBeNull();
        expect(restored?.node_ids).toEqual(expectedNodeIds);
        expect(restored?.promoted_node_id).toBeNull();
        expect(reopened.getGraph().nodes.map((node) => node.id)).toEqual([keptNodeId]);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MindStore suggestions", () => {
  test("create/update/respond/delete validates required fields, trims, filters, and orders", () => {
    const store = new MindStore(":memory:");
    vi.useFakeTimers();
    try {
      setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const a = store.createNode({ title: "A", body: "a", x: 0, y: 0 });
      const b = store.createNode({ title: "B", body: "b", x: 10, y: 0 });
      const c = store.createNode({ title: "C", body: "c", x: 20, y: 0 });
      const insight = store.createInsight({
        title: "Insight",
        narrative: "n",
        node_ids: [a.id, b.id],
      });

      const pending = store.createSuggestion({
        kind: "connection",
        title: "  Bridge the notes  ",
        body: "  Link the two clusters.  ",
        rationale: "  Grounded in the board.  ",
        node_ids: [a.id, a.id, "node_missing", b.id],
        insight_id: insight.id,
      });
      expect(pending.id.startsWith("sug_")).toBe(true);
      expect(pending.kind).toBe("connection");
      expect(pending.title).toBe("Bridge the notes");
      expect(pending.body).toBe("Link the two clusters.");
      expect(pending.rationale).toBe("Grounded in the board.");
      expect(pending.node_ids).toEqual([a.id, b.id]);
      expect(pending.insight_id).toBe(insight.id);
      expect(pending.status).toBe("pending");
      expect(pending.decision_reason).toBeNull();
      expect(pending.decided_at).toBeNull();
      expect(pending.promoted_node_id).toBeNull();
      expect(pending.created_at).toBe("2026-01-01T00:00:00.000Z");
      expect(pending.updated_at).toBe("2026-01-01T00:00:00.000Z");
      expect(store.getSuggestion(pending.id)).toEqual(pending);
      expect(store.getSuggestion("sug_missing")).toBeNull();

      expect(() => store.createSuggestion({ title: "  ", body: "body" })).toThrow(/title/i);
      expect(() => store.createSuggestion({ title: "Title", body: "  " })).toThrow(/body/i);
      expect(() =>
        store.createSuggestion({ title: "Title", body: "body", kind: "bogus" as SuggestionKind }),
      ).toThrow(/Unknown suggestion kind/);
      expect(() =>
        store.createSuggestion({ title: "Title", body: "body", status: "bogus" as SuggestionStatus }),
      ).toThrow(/Unknown suggestion status/);
      expect(() =>
        store.createSuggestion({ title: "Title", body: "body", status: "accepted" }),
      ).toThrow("Decision reason is required when accepting or rejecting a suggestion");
      expect(() =>
        store.createSuggestion({
          title: "Title",
          body: "body",
          status: "rejected",
          decision_reason: "   ",
        }),
      ).toThrow("Decision reason is required when accepting or rejecting a suggestion");
      expect(() =>
        store.createSuggestion({ title: "Title", body: "body", insight_id: "ins_missing" }),
      ).toThrow(/Insight not found/);
      expect(() =>
        store.createSuggestion({ title: "Title", body: "body", promoted_node_id: "node_missing" }),
      ).toThrow(/Node not found/);

      setSystemTime(new Date("2026-01-01T00:01:00.000Z"));
      const rejectedOld = store.createSuggestion({
        title: "Old rejected",
        body: "body",
        status: "rejected",
        decision_reason: "  Not relevant  ",
        decided_at: "2025-12-31T00:00:00.000Z",
        node_ids: [c.id],
      });
      expect(rejectedOld.decision_reason).toBe("Not relevant");
      expect(rejectedOld.decided_at).toBe("2025-12-31T00:00:00.000Z");

      setSystemTime(new Date("2026-01-01T00:02:00.000Z"));
      const acceptedAutoTime = store.createSuggestion({
        title: "Accepted auto time",
        body: "body",
        status: "accepted",
        decision_reason: "  Fits the weekly review  ",
        node_ids: [a.id, c.id],
      });
      expect(acceptedAutoTime.decided_at).toBe("2026-01-01T00:02:00.000Z");

      setSystemTime(new Date("2026-01-01T00:03:00.000Z"));
      const acceptedNewer = store.createSuggestion({
        title: "Accepted newer",
        body: "body",
        status: "accepted",
        decision_reason: "Builds on prior work",
        decided_at: "2026-01-01T00:04:00.000Z",
      });

      const expectedOrder = [pending.id, acceptedNewer.id, acceptedAutoTime.id, rejectedOld.id];
      expect(store.listSuggestionsFiltered().map((item) => item.id)).toEqual(expectedOrder);
      expect(store.getGraph().suggestions.map((item) => item.id)).toEqual(expectedOrder);
      expect(store.getExportJson().suggestions.map((item) => item.id)).toEqual(expectedOrder);
      expect(store.listSuggestionsFiltered({ status: "pending" }).map((item) => item.id)).toEqual([
        pending.id,
      ]);
      expect(store.listSuggestionsFiltered({ insightId: insight.id }).map((item) => item.id)).toEqual([
        pending.id,
      ]);
      expect(store.listSuggestionsFiltered({ nodeId: c.id }).map((item) => item.id)).toEqual([
        acceptedAutoTime.id,
        rejectedOld.id,
      ]);

      setSystemTime(new Date("2026-01-01T05:00:00.000Z"));
      expect(() =>
        store.respondToSuggestion(pending.id, { status: "accepted", decision_reason: "   " }),
      ).toThrow("A short reason is required when accepting or rejecting a suggestion");
      expect(() =>
        store.respondToSuggestion(pending.id, {
          status: "bogus" as "accepted",
          decision_reason: "reason",
        }),
      ).toThrow(/Unknown suggestion status/);
      const responded = store.respondToSuggestion(pending.id, {
        status: "accepted",
        decision_reason: "  Useful weekly trigger  ",
      });
      expect(responded?.status).toBe("accepted");
      expect(responded?.decision_reason).toBe("Useful weekly trigger");
      expect(responded?.decided_at).toBe("2026-01-01T05:00:00.000Z");
      expect(responded?.updated_at).toBe("2026-01-01T05:00:00.000Z");
      expect(
        store.respondToSuggestion("sug_missing", { status: "accepted", decision_reason: "reason" }),
      ).toBeNull();

      setSystemTime(new Date("2026-01-01T06:00:00.000Z"));
      expect(() => store.updateSuggestion(pending.id, { decision_reason: "  " })).toThrow(
        "Decision reason is required when accepting or rejecting a suggestion",
      );
      const edited = store.updateSuggestion(pending.id, {
        decision_reason: "  Sharper weekly trigger  ",
        promoted_node_id: a.id,
      });
      expect(edited?.decision_reason).toBe("Sharper weekly trigger");
      expect(edited?.promoted_node_id).toBe(a.id);
      expect(edited?.updated_at).toBe("2026-01-01T06:00:00.000Z");
      expect(() => store.updateSuggestion(pending.id, { promoted_node_id: "node_missing" })).toThrow(
        /Node not found/,
      );
      expect(store.updateSuggestion("sug_missing", { decision_reason: "x" })).toBeNull();

      expect(store.deleteSuggestion(pending.id)).toBe(true);
      expect(store.deleteSuggestion(pending.id)).toBe(false);
      expect(store.getSuggestion(pending.id)).toBeNull();
    } finally {
      setSystemTime();
      vi.useRealTimers();
      store.close();
    }
  });

  test("listSuggestionFeedback returns decided suggestions with reasons ordered newest first", () => {
    const store = new MindStore(":memory:");
    vi.useFakeTimers();
    try {
      setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const a = store.createNode({ title: "A", body: "a", x: 0, y: 0 });
      const insight = store.createInsight({
        title: "Insight",
        narrative: "n",
        node_ids: [a.id, store.createNode({ title: "B", body: "b", x: 10, y: 0 }).id],
      });
      store.createSuggestion({
        kind: "question",
        title: "Pending item",
        body: "p",
        node_ids: [a.id],
        insight_id: insight.id,
      });
      store.createSuggestion({
        kind: "idea",
        title: "First reject",
        body: "b1",
        node_ids: [a.id],
        status: "rejected",
        decision_reason: "Already covered",
      });

      setSystemTime(new Date("2026-01-01T01:00:00.000Z"));
      store.createSuggestion({
        kind: "experiment",
        title: "Second accept",
        body: "b2",
        insight_id: insight.id,
        status: "accepted",
        decision_reason: "Worth testing",
      });

      setSystemTime(new Date("2026-01-01T02:00:00.000Z"));
      store.createSuggestion({
        kind: "connection",
        title: "Third accept",
        body: "b3",
        node_ids: [a.id],
        status: "accepted",
        decision_reason: "Deepens the chain",
      });

      const feedback = store.listSuggestionFeedback();
      expect(feedback).toEqual([
        {
          kind: "connection",
          title: "Third accept",
          body: "b3",
          status: "accepted",
          decision_reason: "Deepens the chain",
          node_ids: [a.id],
          insight_id: null,
          decided_at: "2026-01-01T02:00:00.000Z",
        },
        {
          kind: "experiment",
          title: "Second accept",
          body: "b2",
          status: "accepted",
          decision_reason: "Worth testing",
          node_ids: [],
          insight_id: insight.id,
          decided_at: "2026-01-01T01:00:00.000Z",
        },
        {
          kind: "idea",
          title: "First reject",
          body: "b1",
          status: "rejected",
          decision_reason: "Already covered",
          node_ids: [a.id],
          insight_id: null,
          decided_at: "2026-01-01T00:00:00.000Z",
        },
      ]);
      expect(feedback.map((item) => item.title)).not.toContain("Pending item");
      expect(store.listSuggestionFeedback(2)).toEqual(feedback.slice(0, 2));
    } finally {
      setSystemTime();
      vi.useRealTimers();
      store.close();
    }
  });

  test("merge_nodes repoints suggestion node_ids and promoted nodes without duplicates", () => {
    const store = new MindStore(":memory:");
    try {
      const a = store.createNode({ title: "A", body: "a", x: 0, y: 0 });
      const b = store.createNode({ title: "B", body: "b", x: 10, y: 0 });
      const c = store.createNode({ title: "C", body: "c", x: 20, y: 0 });

      const mixed = store.createSuggestion({
        title: "Mixed links",
        body: "b",
        node_ids: [a.id, b.id, c.id],
        promoted_node_id: b.id,
      });
      const absorbedOnly = store.createSuggestion({
        title: "Absorbed links",
        body: "b",
        node_ids: [b.id, c.id],
        status: "accepted",
        decision_reason: "useful",
        promoted_node_id: b.id,
      });

      const proposal = store.createProposal({
        op: "merge_nodes",
        reason: "duplicate",
        payload: { source_node_ids: [a.id, b.id], target_title: "Merged", target_body: "merged" },
      });
      store.approveProposal(proposal.id);

      expect(store.getSuggestion(mixed.id)?.node_ids).toEqual([a.id, c.id]);
      expect(store.getSuggestion(mixed.id)?.promoted_node_id).toBe(a.id);
      expect(store.getSuggestion(absorbedOnly.id)?.node_ids).toEqual([a.id, c.id]);
      expect(store.getSuggestion(absorbedOnly.id)?.promoted_node_id).toBe(a.id);
    } finally {
      store.close();
    }
  });

  test("snapshots preserve suggestions, backup restore recovers them, and legacy snapshots normalize to []", () => {
    const dir = mkdtempSync(join(tmpdir(), "mind-suggestion-snap-"));
    const dbPath = join(dir, "mind.db");
    const backupDir = join(dir, "backup");
    try {
      let snapshotId = "";
      const store = new MindStore(dbPath, { backupDir });
      try {
        const a = store.createNode({ title: "A", body: "a", x: 0, y: 0 });
        const b = store.createNode({ title: "B", body: "b", x: 10, y: 0 });
        const insight = store.createInsight({
          title: "Insight",
          narrative: "n",
          node_ids: [a.id, b.id],
        });
        const suggestion = store.createSuggestion({
          kind: "experiment",
          title: "Original suggestion",
          body: "Try a small test.",
          rationale: "Grounded.",
          node_ids: [a.id, b.id],
          insight_id: insight.id,
          status: "accepted",
          decision_reason: "Worth testing",
          promoted_node_id: b.id,
        });
        const baseline = store.writeSnapshot("user", "suggestion baseline");
        snapshotId = baseline.id;
        const before = store.getExportJson();
        expect(before.suggestions).toEqual([suggestion]);
        expect(store.getSnapshotDetail(baseline.id)?.state.suggestions).toEqual([suggestion]);

        store.deleteSuggestion(suggestion.id);
        const added = store.createSuggestion({
          title: "Added later",
          body: "later body",
          status: "rejected",
          decision_reason: "Not needed",
        });
        expect(store.getExportJson().suggestions.some((item) => item.id === added.id)).toBe(true);

        store.restoreSnapshot(baseline.id);
        const after = store.getExportJson();
        expect(after.suggestions).toEqual(before.suggestions);
        expect(store.getSuggestion(added.id)).toBeNull();
        expect(store.getSuggestion(suggestion.id)).toEqual(suggestion);

        const fresh = new MindStore(":memory:", { backupDir });
        try {
          const recovered = fresh.restoreFromBackupIfEmpty();
          expect(recovered.restored).toBe(true);
          expect(fresh.getExportJson().suggestions).toEqual(before.suggestions);
        } finally {
          fresh.close();
        }
      } finally {
        store.close();
      }

      const raw = new Database(dbPath);
      try {
        const row = raw.query("SELECT state_blob FROM snapshots WHERE id = ?").get(snapshotId) as {
          state_blob: string;
        };
        const state = JSON.parse(row.state_blob) as { suggestions?: unknown };
        delete state.suggestions;
        raw.run("UPDATE snapshots SET state_blob = ? WHERE id = ?", [JSON.stringify(state), snapshotId]);
      } finally {
        raw.close();
      }

      const reopened = new MindStore(dbPath);
      try {
        const detail = reopened.getSnapshotDetail(snapshotId);
        expect(detail?.state.suggestions).toEqual([]);
        reopened.restoreSnapshot(snapshotId);
        expect(reopened.getExportJson().suggestions).toEqual([]);
        expect(reopened.getGraph().suggestions).toEqual([]);
        expect(reopened.getGraph().nodes).toHaveLength(2);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("applyStateDump nulls suggestion insight_id and promoted_node_id absent from partial snapshots", () => {
    const dir = mkdtempSync(join(tmpdir(), "mind-suggestion-partial-"));
    const dbPath = join(dir, "mind.db");
    try {
      let snapshotId = "";
      let suggestionId = "";
      let keptNodeId = "";
      const store = new MindStore(dbPath);
      try {
        const a = store.createNode({ title: "A", body: "a", x: 0, y: 0 });
        const b = store.createNode({ title: "B", body: "b", x: 10, y: 0 });
        keptNodeId = a.id;
        const insight = store.createInsight({
          title: "Insight",
          narrative: "n",
          node_ids: [a.id, b.id],
        });
        const suggestion = store.createSuggestion({
          title: "Partial suggestion",
          body: "b",
          insight_id: insight.id,
          status: "accepted",
          decision_reason: "Useful",
          promoted_node_id: b.id,
        });
        suggestionId = suggestion.id;
        snapshotId = store.writeSnapshot("user", "partial suggestion baseline").id;
      } finally {
        store.close();
      }

      const raw = new Database(dbPath);
      try {
        const row = raw.query("SELECT state_blob FROM snapshots WHERE id = ?").get(snapshotId) as {
          state_blob: string;
        };
        const state = JSON.parse(row.state_blob) as {
          nodes: Array<{ id: string }>;
          insights?: unknown;
        };
        state.nodes = state.nodes.filter((node) => node.id === keptNodeId);
        delete state.insights;
        raw.run("UPDATE snapshots SET state_blob = ? WHERE id = ?", [JSON.stringify(state), snapshotId]);
      } finally {
        raw.close();
      }

      const reopened = new MindStore(dbPath);
      try {
        reopened.restoreSnapshot(snapshotId);
        const restored = reopened.getSuggestion(suggestionId);
        expect(restored).not.toBeNull();
        expect(restored?.insight_id).toBeNull();
        expect(restored?.promoted_node_id).toBeNull();
        expect(reopened.getGraph().nodes.map((node) => node.id)).toEqual([keptNodeId]);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
