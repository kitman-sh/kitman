# syntax=docker/dockerfile:1.7
# container-closure: worker
ARG BUN_IMAGE=oven/bun@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d
ARG RUNTIME_IMAGE=gcr.io/distroless/base-debian12@sha256:fabbf1c0c357a3d42550111351daed089b20a2c954df13ee2fcff60602515e84

FROM scratch AS manifests
WORKDIR /app
COPY package.json bun.lock bunfig.toml tsconfig.base.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/cli/package.json apps/cli/package.json
COPY apps/mcp/package.json apps/mcp/package.json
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

FROM ${BUN_IMAGE} AS deps
WORKDIR /app
ENV BUN_CONFIG_NO_UPDATE_NOTIFIER=1 BUN_INSTALL_CACHE_DIR=/tmp/bun-cache CI=1
COPY --from=manifests /app ./
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts --filter @kitman/worker

FROM scratch AS source
WORKDIR /app
COPY apps/worker apps/worker
COPY apps/mcp apps/mcp
COPY packages/application packages/application
COPY packages/core packages/core
COPY packages/db packages/db
COPY packages/live packages/live
COPY packages/tasks packages/tasks
COPY packages/oversight packages/oversight
COPY packages/sdk packages/sdk

FROM deps AS dev
COPY --from=source --chown=1000:1000 /app ./
USER 1000:1000
ENTRYPOINT ["bun", "apps/worker/src/index.ts"]

FROM dev AS test
USER 0
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts
RUN bun --filter @kitman/worker test && bun --filter @kitman/worker typecheck

FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS build
ARG TARGETARCH
WORKDIR /app
ENV BUN_CONFIG_NO_UPDATE_NOTIFIER=1 BUN_INSTALL_CACHE_DIR=/tmp/bun-cache CI=1
COPY --from=manifests /app ./
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts
COPY --from=source /app ./
RUN case "${TARGETARCH}" in amd64) target=bun-linux-x64 ;; arm64) target=bun-linux-arm64 ;; *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; esac \
  && ln -s /app/node_modules /tmp/node_modules && cd /tmp \
  && bun build --compile --bytecode --format=esm --no-compile-autoload-bunfig --target="$target" /app/apps/worker/src/index.ts --outfile=/out/kitman-worker

FROM ${RUNTIME_IMAGE} AS runtime
# Feedback fixes are reconciled against the version the control plane runs.
ARG KITMAN_VERSION=0.0.0-dev
WORKDIR /app
COPY --from=build --chown=1000:1000 /out/kitman-worker /app/kitman-worker
ENV KITMAN_VERSION=${KITMAN_VERSION}
USER 1000:1000
ENTRYPOINT ["/app/kitman-worker"]
