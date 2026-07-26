# Outpost server image — Fastify API + the built web UI on a single origin.
# Build context is the REPO ROOT (workspace deps use `workspace:*`, so a
# single-package copy cannot resolve them):
#   docker build -f apps/server/Dockerfile -t outpost-server .
#
# There is no compile step: the server runs TypeScript directly under `tsx`
# (apps/server/package.json `start`). The image therefore ships source + tsx.
#
# Native module note: `better-sqlite3` is compiled/downloaded during install and
# is ABI-bound to the Node major it was installed against. The build and runtime
# stages use the SAME `node:22-bookworm-slim` base for exactly that reason — the
# only thing the second stage drops is the C toolchain and the pnpm store.

ARG NODE_IMAGE=node:22-bookworm-slim

# ============================================================================
# Stage 1 — install workspace deps (incl. dev: `tsx` runs the server and `vite`
# builds the UI) and build the web bundle.
# ============================================================================
FROM ${NODE_IMAGE} AS build

# python3/make/g++ are needed if better-sqlite3 has no prebuilt binary for this
# platform and falls back to building from source. Present only in this stage.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends python3 make g++; \
    rm -rf /var/lib/apt/lists/*

# Pin pnpm to the repo's packageManager version.
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@9.10.0 --activate

WORKDIR /app

# Manifests first so the install layer caches independently of source edits.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/sandbox-image/package.json packages/sandbox-image/package.json
COPY packages/shared/api/package.json packages/shared/api/package.json
COPY packages/shared/claude-adapters/package.json packages/shared/claude-adapters/package.json

# NODE_ENV is deliberately unset here: `production` would make pnpm skip the dev
# deps this image needs at runtime (tsx) and at build time (vite).
RUN pnpm install --frozen-lockfile

COPY . .

# Produces apps/web/dist, which the server serves (src/static/serve.ts).
RUN pnpm --filter @outpost/web build

# ============================================================================
# Stage 2 — runtime. Same base as the build stage, so the better-sqlite3 binding
# compiled above matches this Node ABI exactly.
# ============================================================================
FROM ${NODE_IMAGE} AS runtime

ENV NODE_ENV=production
# SQLite must live on the mounted volume (see fly.toml [mounts]); the default
# `outpost.db` would land on the ephemeral image layer and vanish on redeploy.
ENV OUTPOST_DB_PATH=/data/outpost.db
ENV PORT=3001

WORKDIR /app

# Whole tree, symlinks intact: pnpm's node_modules layout is a symlink farm into
# .pnpm, so partial copies break module resolution. Includes apps/web/dist and
# apps/server/drizzle (migrations run at boot from src/db/migrate.ts).
COPY --from=build /app /app

# `node` is a non-root user that already exists in the base image. The volume
# mount point is created and chowned here; Fly mounts the volume over it, so the
# entrypoint re-asserts ownership at boot.
RUN mkdir -p /data && chown -R node:node /data

COPY --chmod=0755 apps/server/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

WORKDIR /app/apps/server

EXPOSE 3001

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
# tsx is resolved from the server package's own node_modules; the repo `start`
# script adds only --env-file-if-exists=.env, which is a local-dev convenience
# (in production every value comes from the process environment).
CMD ["/app/apps/server/node_modules/.bin/tsx", "src/index.ts"]
