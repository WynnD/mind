# mind

`mind` is a self-hosted spatial idea map with AI-assisted capture. Write a thought in plain language and an OpenAI-compatible LLM distills it into linked cards, clusters, and themes on a canvas. Save URLs and media as read-later sources, generate grounded research briefs through SearXNG, track a linked daily checklist, replay snapshots on a timeline, and surface sentence-form **Insights** with testable hypotheses and canvas spotlight.

## Quick start

### Bun

```bash
bun install && cd web && bun install && cd .. && bun run build && bun start
```

Copy `.env.example` to `.env` and point `LLM_URL`, `LLM_MODEL`, and (optionally) `LLM_API_KEY` at any OpenAI-compatible chat completions endpoint. The app listens on `http://localhost:3000`.

### Docker

```bash
docker build -t mind .
docker run --rm -p 3000:3000 --env-file .env -v mind-data:/data mind
```

CI publishes `linux/amd64` images to GHCR on every push to `main`:

```bash
docker pull ghcr.io/wynnd/mind:latest
```

## Environment variables

`.env.example` is a ready-to-edit template for all supported variables.

| Variable | Default / example | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP server port |
| `DB_PATH` | `./data/mind.db` | SQLite database path |
| `BACKUP_DIR` | `./backups` | Directory for SQLite backups (backups run when set) |
| `BACKUP_INTERVAL_MS` | `900000` | Backup interval in milliseconds |
| `LLM_URL` | `http://127.0.0.1:8080` | OpenAI-compatible API base URL (with or without `/v1`) |
| `LLM_MODEL` | `gpt-4o-mini` | Model for the fast tier |
| `LLM_THINKING_MODEL` | `gpt-4o` | Model for the thinking tier (defaults to `LLM_MODEL`) |
| `LLM_API_KEY` | unset | Bearer token (`Authorization: Bearer ...`) for the LLM API |
| `LLM_ALLOWED_MODELS` | unset | Comma-separated allowlist; unset allows any model |
| `LLM_TIMEOUT_MS` | `180000` | Per-request LLM timeout in milliseconds |
| `SEARXNG_URL` | unset | SearXNG instance for research briefs |
| `MIND_AUTH_PASSWORD` | unset | Password login (open access when unset) |
| `MIND_SESSION_SECRET` | unset | Secret for signing session cookies |
| `MIND_CAPTURE_TOKEN` | unset | Bearer token for the capture endpoint |
| `MIND_USER_AGENT` | `mind-bot/1.0 (+https://github.com/WynnD/mind)` | User-Agent for URL previews |

## License

MIT — see [LICENSE](LICENSE).
