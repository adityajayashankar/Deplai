# Deplai nextjs-v1 images. Build context is Connector/.
# Build both with: npx tsx scripts/build-coding-worker.ts
#   --target nextjs-runtime -> deplai-nextjs-runtime:1.0.0 (preview setup and app containers)
#   --target worker         -> deplai-coding-worker:1.0.0  (ephemeral, non-root, no provider keys, no Docker socket)
ARG NODE_IMAGE=node:22.23.3-bookworm-slim@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c

FROM ${NODE_IMAGE} AS starter
ENV NEXT_TELEMETRY_DISABLED=1 PRISMA_HIDE_UPDATE_MESSAGE=1 CHECKPOINT_DISABLE=1
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/deplai/starter
COPY templates/nextjs-v1/package.json templates/nextjs-v1/package-lock.json ./
RUN npm ci --no-audit --no-fund && npx prisma --version >/dev/null \
 && test -f node_modules/@prisma/engines/libquery_engine-debian-openssl-3.0.x.so.node \
 && test -x node_modules/@prisma/engines/schema-engine-debian-openssl-3.0.x

FROM ${NODE_IMAGE} AS nextjs-runtime
# Previews and workers have no internet: Prisma must use the engines installed at image build.
ENV NEXT_TELEMETRY_DISABLED=1 PRISMA_HIDE_UPDATE_MESSAGE=1 CHECKPOINT_DISABLE=1 \
    HOME=/tmp npm_config_update_notifier=false \
    DEPLAI_PREINSTALLED_MODULES=/opt/deplai/starter/node_modules \
    PRISMA_QUERY_ENGINE_LIBRARY=/opt/deplai/starter/node_modules/@prisma/engines/libquery_engine-debian-openssl-3.0.x.so.node \
    PRISMA_SCHEMA_ENGINE_BINARY=/opt/deplai/starter/node_modules/@prisma/engines/schema-engine-debian-openssl-3.0.x \
    PRISMA_ENGINES_CHECKSUM_IGNORE_MISSING=1
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10001 worker && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin worker \
 && mkdir -p /workspace/node_modules /job /app && chown -R 10001:10001 /workspace /app
COPY templates/nextjs-v1/package-lock.json /opt/deplai/starter/package-lock.json
COPY --from=starter /opt/deplai/starter/node_modules /opt/deplai/starter/node_modules
USER 10001:10001
WORKDIR /app

FROM nextjs-runtime AS worker
ENV NODE_ENV=production DEPLAI_WORKSPACE=/workspace DEPLAI_JOB_PATH=/job/job.json
USER root
WORKDIR /opt/deplai/worker
COPY docker/coding-worker/package.json docker/coding-worker/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --chmod=0644 docker/coding-worker/dist/entry.mjs ./entry.mjs
USER 10001:10001
WORKDIR /workspace
ENTRYPOINT ["node", "/opt/deplai/worker/entry.mjs"]
