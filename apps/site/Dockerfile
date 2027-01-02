# syntax=docker/dockerfile:1.7
# container-closure: site
ARG BUN_IMAGE=oven/bun@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d

FROM scratch AS manifests
WORKDIR /app
COPY package.json bun.lock bunfig.toml tsconfig.base.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/cli/package.json apps/cli/package.json
COPY apps/mcp/package.json apps/mcp/package.json
COPY apps/site/package.json apps/site/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/agent-runtime/package.json packages/agent-runtime/package.json
COPY packages/application/package.json packages/application/package.json
COPY packages/brand/package.json packages/brand/package.json
COPY packages/context/package.json packages/context/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/live/package.json packages/live/package.json
COPY packages/oversight/package.json packages/oversight/package.json
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/capture-agent-browser/package.json packages/capture-agent-browser/package.json
COPY packages/tasks/package.json packages/tasks/package.json

FROM scratch AS source
WORKDIR /app
COPY apps/mcp apps/mcp
COPY apps/site apps/site
COPY apps/web/content apps/web/content
COPY docker/self-host docker/self-host
COPY packages/brand packages/brand
COPY packages/core packages/core

FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS build
WORKDIR /app
ENV BUN_CONFIG_NO_UPDATE_NOTIFIER=1 BUN_INSTALL_CACHE_DIR=/tmp/bun-cache CI=1
COPY --from=manifests /app ./
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts --filter @kitman/site
COPY --from=source /app ./
ENV NODE_ENV=production
RUN bun --filter @kitman/site build

FROM ${BUN_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production NITRO_HOST=0.0.0.0 NITRO_PORT=3000
COPY --from=build --chown=1000:1000 /app/apps/site/.output /app/.output
EXPOSE 3000
USER 1000:1000
ENTRYPOINT ["bun", ".output/server/index.mjs"]
