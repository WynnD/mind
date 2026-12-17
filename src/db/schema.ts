import type { Database } from "bun:sqlite";

export function initSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS captures (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      source TEXT NOT NULL,
      raw_text TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS clusters (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      research_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS nodes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      kind TEXT NOT NULL DEFAULT 'idea',
      source_json TEXT,
      research_json TEXT,
      cluster_id TEXT REFERENCES clusters(id) ON DELETE SET NULL,
      x REAL NOT NULL DEFAULT 0,
      y REAL NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      capture_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_revisited_at TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS edges (
      id TEXT PRIMARY KEY,
      from_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      to_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      relation TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      strength INTEGER NOT NULL DEFAULT 2,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS proposals (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      capture_id TEXT REFERENCES captures(id) ON DELETE SET NULL,
      op TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending'
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      due_date TEXT,
      status TEXT NOT NULL DEFAULT 'todo',
      linked_node_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      deleted_at TEXT
    );

    CREATE TABLE IF NOT EXISTS insights (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      narrative TEXT NOT NULL,
      hypothesis TEXT NOT NULL DEFAULT '',
      node_ids_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'saved',
      origin TEXT NOT NULL DEFAULT 'user',
      promoted_node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS suggestions (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'question',
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      rationale TEXT NOT NULL DEFAULT '',
      node_ids_json TEXT NOT NULL DEFAULT '[]',
      insight_id TEXT REFERENCES insights(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      decision_reason TEXT,
      decided_at TEXT,
      promoted_node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS snapshots (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      actor TEXT NOT NULL,
      summary TEXT NOT NULL,
      state_blob TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_nodes_cluster ON nodes(cluster_id);
    CREATE INDEX IF NOT EXISTS idx_nodes_status ON nodes(status);
    CREATE INDEX IF NOT EXISTS idx_edges_from ON edges(from_node_id);
    CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(to_node_id);
    CREATE INDEX IF NOT EXISTS idx_proposals_status ON proposals(status);
    CREATE INDEX IF NOT EXISTS idx_snapshots_created ON snapshots(created_at);
    CREATE INDEX IF NOT EXISTS idx_insights_status ON insights(status);
    CREATE INDEX IF NOT EXISTS idx_suggestions_status ON suggestions(status);
  `);

  // Additive migration: pre-theme DBs keep their rows; the new column defaults to an empty tag list.
  const nodeColumns = db.query("PRAGMA table_info(nodes)").all() as Array<{ name: string }>;
  if (!nodeColumns.some((column) => column.name === "themes_json")) {
    db.exec("ALTER TABLE nodes ADD COLUMN themes_json TEXT NOT NULL DEFAULT '[]';");
  }
  if (!nodeColumns.some((column) => column.name === "kind")) {
    db.exec("ALTER TABLE nodes ADD COLUMN kind TEXT NOT NULL DEFAULT 'idea';");
  }
  if (!nodeColumns.some((column) => column.name === "source_json")) {
    db.exec("ALTER TABLE nodes ADD COLUMN source_json TEXT;");
  }
  if (!nodeColumns.some((column) => column.name === "research_json")) {
    db.exec("ALTER TABLE nodes ADD COLUMN research_json TEXT;");
  }

  const clusterColumns = db.query("PRAGMA table_info(clusters)").all() as Array<{ name: string }>;
  if (!clusterColumns.some((column) => column.name === "research_json")) {
    db.exec("ALTER TABLE clusters ADD COLUMN research_json TEXT;");
  }

  // Additive migration: pre-strength edges keep their rows and default to a moderate link.
  const edgeColumns = db.query("PRAGMA table_info(edges)").all() as Array<{ name: string }>;
  if (!edgeColumns.some((column) => column.name === "strength")) {
    db.exec("ALTER TABLE edges ADD COLUMN strength INTEGER NOT NULL DEFAULT 2;");
  }
}
