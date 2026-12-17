import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { MindStore } from "./db/store";
import { OpenAiLlmClient } from "./llm/client";
import { CaptureService } from "./services/capture";
import { InsightService } from "./services/insights";
import { ResearchService } from "./services/research";
import { SearxngClient } from "./services/searxng";
import { SuggestionService } from "./services/suggestions";
import { createApp } from "./server";

const port = Number(process.env.PORT ?? 3000);
const dbPath = process.env.DB_PATH ?? "./data/mind.db";
if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });

const store = new MindStore(
  dbPath,
  process.env.BACKUP_DIR ? { backupDir: process.env.BACKUP_DIR } : undefined,
);
const recovered = store.restoreFromBackupIfEmpty();
if (recovered.restored) {
  console.log(`mind auto-restored ${recovered.nodes} nodes, ${recovered.captures} captures from backup latest.json`);
}

const backupIntervalMs = Number(process.env.BACKUP_INTERVAL_MS ?? 15 * 60 * 1000);
let backupTimer: ReturnType<typeof setInterval> | null = null;
if (process.env.BACKUP_DIR && Number.isFinite(backupIntervalMs) && backupIntervalMs > 0) {
  const runBackup = (): void => {
    try {
      store.writeSqliteBackup();
    } catch (err) {
      console.error("mind sqlite backup failed:", err);
    }
  };
  runBackup();
  backupTimer = setInterval(runBackup, backupIntervalMs);
}

const llm = new OpenAiLlmClient();
const captureService = CaptureService(store, llm);
const insightService = InsightService(store, llm);
const suggestionService = SuggestionService(store, llm);
const searchClient = new SearxngClient();
const researchService = ResearchService(store, llm, searchClient);
const authPassword = process.env.MIND_AUTH_PASSWORD;
const mediaDir = process.env.MEDIA_DIR ?? (dbPath !== ":memory:" ? join(dirname(dbPath), "media") : undefined);
const backupDir = process.env.BACKUP_DIR;
const app = createApp({
  store,
  captureService,
  researchService,
  insightService,
  suggestionService,
  captureToken: process.env.MIND_CAPTURE_TOKEN,
  authPassword,
  sessionSecret: process.env.MIND_SESSION_SECRET,
  staticDir: process.env.STATIC_DIR ?? "./web/dist",
  ...(mediaDir !== undefined ? { mediaDir } : {}),
  ...(backupDir !== undefined ? { backupDir } : {}),
});

const server = Bun.serve({ port, idleTimeout: 255, fetch: app });
const authMode = authPassword && authPassword.length > 0 ? "password" : "open";
const searxngMode = searchClient.isConfigured() ? "configured" : "off";
console.log(
  `mind listening on http://localhost:${server.port} (db: ${dbPath}, model: ${llm.model}, auth: ${authMode}, searxng: ${searxngMode})`,
);

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`mind shutting down (${signal})`);
  if (backupTimer) clearInterval(backupTimer);
  try {
    store.writeSqliteBackup();
  } catch (err) {
    console.error("mind shutdown sqlite backup failed:", err);
  }
  server.stop();
  store.close();
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
