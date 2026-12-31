# ═══════════════════════════════════════════════
# Deft — Multi-stage Production Dockerfile
# ═══════════════════════════════════════════════

# Stage 1: Dependencies
ARG NODE_IMAGE=node:22-alpine@sha256:2c752226d477b4a886378baa95b9af252be59301b725fdb0b7e15208131505a8
FROM ${NODE_IMAGE} AS deps
RUN corepack enable && corepack prepare pnpm@11.10.0 --activate
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/web/package.json apps/web/
COPY apps/api/package.json apps/api/
COPY packages/app-kit/package.json packages/app-kit/
COPY packages/db/package.json packages/db/
COPY packages/doc-schema/package.json packages/doc-schema/
COPY packages/sheet-schema/package.json packages/sheet-schema/
COPY packages/shared/package.json packages/shared/
COPY packages/mcp/package.json packages/mcp/
# pnpm-workspace.yaml patchedDependencies: the frozen install applies these.
COPY patches ./patches
RUN --mount=type=cache,id=deft-pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm --fetch-timeout 300000 install --frozen-lockfile

# Stage 2: Build
FROM ${NODE_IMAGE} AS builder
RUN corepack enable && corepack prepare pnpm@11.10.0 --activate
WORKDIR /app

# NEXT_PUBLIC_* values are compiled into the browser bundle by Next.js.
# docker-compose passes these as build args; declare and export them before
# `next build` so self-hosted installs on custom domains/ports do not silently
# fall back to localhost:3001.
ARG NEXT_PUBLIC_APP_URL=__DEFT_APP_URL__
ARG NEXT_PUBLIC_API_URL=__DEFT_API_URL__
ARG NEXT_PUBLIC_WS_URL=__DEFT_WS_URL__
ARG NEXT_PUBLIC_FEATURE_HUDDLES=false
ARG NEXT_PUBLIC_FEATURE_WEB_APP_INSTALL=false
ARG NEXT_PUBLIC_FEATURE_APPS=false
ARG NEXT_PUBLIC_FEATURE_APP_RESOURCE_SYNC=false
ARG NEXT_PUBLIC_FEATURE_APP_ATTACHMENT_BROKER=false
ARG NEXT_PUBLIC_FEATURE_APP_PRIVATE_SHARING=false
ARG NEXT_PUBLIC_FEATURE_APP_PRIVATE_MCP=false
ARG NEXT_PUBLIC_FEATURE_WORK_RECORD_HANDOFF=false
ARG NEXT_PUBLIC_DEFT_SELF_HOSTED=false
ARG NEXT_PUBLIC_DEFT_EXPERIENCE_READ_TRACE=false
ARG DEFT_RELEASE_VERSION=
ENV NEXT_PUBLIC_APP_URL=$NEXT_PUBLIC_APP_URL
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_WS_URL=$NEXT_PUBLIC_WS_URL
ENV NEXT_PUBLIC_FEATURE_HUDDLES=$NEXT_PUBLIC_FEATURE_HUDDLES
ENV NEXT_PUBLIC_FEATURE_WEB_APP_INSTALL=$NEXT_PUBLIC_FEATURE_WEB_APP_INSTALL
ENV NEXT_PUBLIC_FEATURE_APPS=$NEXT_PUBLIC_FEATURE_APPS
ENV NEXT_PUBLIC_FEATURE_APP_RESOURCE_SYNC=$NEXT_PUBLIC_FEATURE_APP_RESOURCE_SYNC
ENV NEXT_PUBLIC_FEATURE_APP_ATTACHMENT_BROKER=$NEXT_PUBLIC_FEATURE_APP_ATTACHMENT_BROKER
ENV NEXT_PUBLIC_FEATURE_APP_PRIVATE_SHARING=$NEXT_PUBLIC_FEATURE_APP_PRIVATE_SHARING
ENV NEXT_PUBLIC_FEATURE_APP_PRIVATE_MCP=$NEXT_PUBLIC_FEATURE_APP_PRIVATE_MCP
ENV NEXT_PUBLIC_FEATURE_WORK_RECORD_HANDOFF=$NEXT_PUBLIC_FEATURE_WORK_RECORD_HANDOFF
ENV NEXT_PUBLIC_DEFT_SELF_HOSTED=$NEXT_PUBLIC_DEFT_SELF_HOSTED
ENV NEXT_PUBLIC_DEFT_EXPERIENCE_READ_TRACE=$NEXT_PUBLIC_DEFT_EXPERIENCE_READ_TRACE
ENV DEFT_RELEASE_VERSION=$DEFT_RELEASE_VERSION
ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_OPTIONS=--max-old-space-size=4096
ENV RAYON_NUM_THREADS=1
ENV UV_THREADPOOL_SIZE=1

COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/web/node_modules ./apps/web/node_modules
COPY --from=deps /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=deps /app/packages/app-kit/node_modules ./packages/app-kit/node_modules
COPY --from=deps /app/packages/db/node_modules ./packages/db/node_modules
COPY --from=deps /app/packages/doc-schema/node_modules ./packages/doc-schema/node_modules
COPY --from=deps /app/packages/sheet-schema/node_modules ./packages/sheet-schema/node_modules
COPY --from=deps /app/packages/mcp/node_modules ./packages/mcp/node_modules
COPY --from=deps /app/packages/shared/node_modules ./packages/shared/node_modules
COPY . .
# Same files, older timestamps: pnpm reinstalls before a run or exec when a
# patch file is newer than the install, as the checkout's copy can be when the
# deps stage comes from the build cache.
COPY --from=deps /app/patches ./patches
# The document-import worker entry is bundled here, from the sources this
# stage just copied, so the bundle and the sources in the image always match.
# The API checks the bundle's manifest against those sources before using it.
# build-server.ts makes the one file that docker-entrypoint.sh starts the API
# from; upgrades and operator scripts keep running from the sources.
RUN pnpm --filter @deft/app-kit build \
    && pnpm --filter @deft/api exec node --import tsx src/scripts/build-import-worker.ts \
    && pnpm --filter @deft/api exec node --import tsx src/scripts/build-server.ts \
    && pnpm --filter @deft/web exec tsc --noEmit --incremental false \
    && pnpm --filter @deft/web exec node scripts/pdf-viewer/build.mjs \
    && pnpm --filter @deft/web exec node scripts/agent-bridge/build.mjs \
    && pnpm --filter @deft/web exec next build --webpack \
    && rm -rf /app/apps/web/.next/cache \
    && chmod -R a+rX /app/apps /app/packages /app/scripts /app/release /app/modules /app/*.* /app/LICENSE /app/NOTICE
# The servers run as node, so the files above must be readable whatever file
# modes the checkout had. What `next build` keeps in .next/cache is only read by
# a later build, so it does not go into the image.

# Stage 3: Production dependencies only
FROM ${NODE_IMAGE} AS prod-deps
RUN corepack enable && corepack prepare pnpm@11.10.0 --activate
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/web/package.json apps/web/
COPY apps/api/package.json apps/api/
COPY packages/app-kit/package.json packages/app-kit/
COPY packages/db/package.json packages/db/
COPY packages/doc-schema/package.json packages/doc-schema/
COPY packages/sheet-schema/package.json packages/sheet-schema/
COPY packages/shared/package.json packages/shared/
COPY packages/mcp/package.json packages/mcp/
COPY patches ./patches
RUN --mount=type=cache,id=deft-pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm --fetch-timeout 300000 install --prod --frozen-lockfile

# Stage 4: Strip dev node_modules, test suites, and server sourcemaps before the final
# stage so they never enter an image layer. (Keep the stage name distinct from the
# final stage so tests slicing on the runner stage header always match the final stage.)
FROM ${NODE_IMAGE} AS pruned-assets
COPY --from=builder /app/apps/api /app/apps/api
COPY --from=builder /app/packages /app/packages
RUN rm -rf /app/apps/api/node_modules \
           /app/apps/api/test \
           /app/apps/api/dist/server/*.map \
           /app/packages/*/node_modules \
           /app/packages/*/test

# Stage 5: Production
FROM ${NODE_IMAGE} AS runner
ARG DEFT_RELEASE_VERSION=
ARG VCS_REF=unknown
ARG SOURCE_URL=https://github.com/Maneek21/Deft
LABEL org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.source=$SOURCE_URL \
      org.opencontainers.image.revision=$VCS_REF
# Runtime maintenance commands still use pnpm. Keep the runtime aligned with
# packageManager so Corepack never needs to download a different pnpm at boot.
# The shared folder lets root and node use the same copy.
ENV COREPACK_HOME=/usr/local/share/corepack
RUN corepack enable && corepack prepare pnpm@11.10.0 --activate \
    && rm -rf /usr/local/lib/node_modules/npm \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app

ENV NODE_ENV=production
ENV API_PORT=3001
ENV DEFT_BUILD_SOURCE_URL=$SOURCE_URL
ENV DEFT_RELEASE_VERSION=$DEFT_RELEASE_VERSION
ENV DEFT_BUILD_COMMIT=$VCS_REF

# Copy production dependencies
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/apps/web/node_modules ./apps/web/node_modules
COPY --from=prod-deps /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=prod-deps /app/packages/app-kit/node_modules ./packages/app-kit/node_modules
COPY --from=prod-deps /app/packages/db/node_modules ./packages/db/node_modules
COPY --from=prod-deps /app/packages/doc-schema/node_modules ./packages/doc-schema/node_modules
COPY --from=prod-deps /app/packages/sheet-schema/node_modules ./packages/sheet-schema/node_modules
COPY --from=prod-deps /app/packages/mcp/node_modules ./packages/mcp/node_modules
COPY --from=prod-deps /app/packages/shared/node_modules ./packages/shared/node_modules

# Copy built artifacts (without dev node_modules, tests, or server sourcemaps)
COPY --from=builder /app/apps/web/.next ./apps/web/.next
COPY --from=builder /app/apps/web/public ./apps/web/public
COPY --from=builder /app/apps/web/package.json ./apps/web/
COPY --from=builder /app/apps/web/next.config.ts ./apps/web/
COPY --from=pruned-assets /app/apps/api ./apps/api
COPY --from=pruned-assets /app/packages ./packages
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/release ./release
COPY --from=builder /app/modules ./modules
COPY --from=builder /app/package.json ./
COPY --from=builder /app/pnpm-workspace.yaml ./
COPY --from=builder /app/pnpm-lock.yaml ./
COPY --from=builder /app/LICENSE ./
COPY --from=builder /app/NOTICE ./
COPY --from=builder /app/THIRD-PARTY-LICENSES.md ./

# Root maintenance scripts (selfhost:doctor, selfhost:smoke, test:product-browser:seed)
# invoke `tsx` from /app. Reuse @deft/db's production tsx without installing root devDeps.
RUN mkdir -p /app/node_modules/.bin \
    && ln -sf ../packages/db/node_modules/tsx /app/node_modules/tsx \
    && ln -sf ../../packages/db/node_modules/.bin/tsx /app/node_modules/.bin/tsx

# Compile the API's sources once, for a start without the built file. This runs in the
# last stage because tsx keeps results per file path and per TypeScript settings.
RUN node scripts/build-api-compile-cache.mjs

# The only folders the servers write to. docker-entrypoint.sh starts as root,
# hands existing uploads to node, then runs the web and API servers as node.
# The root group can write too: a container with every capability dropped stays
# root but loses root's right to write anywhere.
RUN mkdir -p uploads apps/api/uploads apps/web/.next/cache \
    && chown node:root uploads apps/api/uploads apps/web/.next/cache \
    && chmod 775 uploads apps/api/uploads apps/web/.next/cache

EXPOSE 3000 3001

# Start both web and API. Use the locally-installed next binary (pnpm exec),
# not `npx next start` — npx downloads a fresh next install to ~/.npm/_npx/
# that lacks the Turbopack runtime files our build produced.
CMD ["sh", "/app/scripts/docker-entrypoint.sh"]
