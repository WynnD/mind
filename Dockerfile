# Multi-stage build: compile the visual board, then ship only runtime artifacts.

# ---- Stage 1: web build ----
FROM oven/bun:1-alpine AS web-builder
WORKDIR /app

COPY package.json bun.lock ./
COPY web/package.json web/bun.lock* ./web/
RUN bun install --frozen-lockfile && cd web && bun install --frozen-lockfile

COPY src/layout.ts ./src/layout.ts
COPY web ./web
RUN cd web && bun run build

# ---- Stage 2: runtime ----
FROM oven/bun:1-alpine AS runtime
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile

COPY src ./src
COPY --from=web-builder /app/web/dist ./web/dist

EXPOSE 3000
ENV PORT=3000 \
    STATIC_DIR=/app/web/dist \
    DB_PATH=/data/mind.db

CMD ["bun", "src/index.ts"]
