# syntax=docker/dockerfile:1.7
#
# Standalone server image. Build from the repository root:
#   docker build -f deploy/Dockerfile -t lab-server-monitor:0.21.15 .
#
FROM node:22-bookworm-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@12.14.0 --activate
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/package.json
RUN pnpm install --frozen-lockfile --filter servermonitor-backend...
COPY apps/server apps/server
RUN pnpm --filter servermonitor-backend build

FROM node:22-bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates tini \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    SERVERMONITOR_DATA_DIR=/data \
    SERVERMONITOR_HOST=0.0.0.0 \
    NODE_PATH=/app/node_modules
COPY --from=build /src/apps/server/dist /app/dist
COPY --from=build /src/apps/server/dist/vendor/node_modules /app/node_modules
COPY --from=build /src/apps/server/scripts/backup-lib.mjs /app/scripts/backup-lib.mjs
COPY --from=build /src/apps/server/scripts/backup.mjs /app/scripts/backup.mjs
COPY --from=build /src/apps/server/scripts/restore.mjs /app/scripts/restore.mjs
RUN rm -rf /app/dist/vendor \
    && mkdir -p /data \
    && chown -R node:node /data /app
USER node
VOLUME ["/data"]
EXPOSE 8080
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:8080/readyz').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.cjs", "--serve"]
