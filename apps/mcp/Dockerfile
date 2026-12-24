# syntax=docker/dockerfile:1.7
# container-closure: mcp
ARG BUN_IMAGE=oven/bun@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8
# cc, not base: the secure-exec sidecar links libgcc.
ARG RUNTIME_IMAGE=gcr.io/distroless/cc-debian12@sha256:e5d81ddde149641e2a9ba55be4545bc125c67de07508b03ba4c22e6eb0ded5aa

FROM ${BUN_IMAGE} AS deps
WORKDIR /app
ENV BUN_CONFIG_NO_UPDATE_NOTIFIER=1 BUN_INSTALL_CACHE_DIR=/tmp/bun-cache CI=1
COPY package.json bun.lock bunfig.toml tsconfig.base.json ./
COPY patches patches
COPY apps/api/package.json apps/api/package.json
COPY apps/cli/package.json apps/cli/package.json
COPY apps/mcp/package.json apps/mcp/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/agent-runtime/package.json packages/agent-runtime/package.json
COPY packages/application/package.json packages/application/package.json
COPY packages/context/package.json packages/context/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/live/package.json packages/live/package.json
COPY packages/oversight/package.json packages/oversight/package.json
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/tasks/package.json packages/tasks/package.json
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts --filter @kitman/mcp

FROM deps AS dev
COPY --chown=1000:1000 apps/mcp apps/mcp
COPY --chown=1000:1000 packages/core packages/core
COPY --chown=1000:1000 packages/live packages/live
COPY --chown=1000:1000 packages/sdk packages/sdk
COPY --chown=1000:1000 packages/tasks packages/tasks
USER 1000:1000
ENTRYPOINT ["bun", "apps/mcp/src/container.ts"]

FROM dev AS test
USER 0
# The test and typecheck scripts run through these.
COPY scripts/script.ts scripts/test.ts scripts/test-plan.ts scripts/test-preload.ts scripts/test-workspaces.ts scripts/thread-budget.ts scripts/with-threads.ts scripts/
# The docs index tests check the generated index against the guides.
COPY apps/web/content/docs apps/web/content/docs
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts
RUN bun --filter @kitman/mcp test && bun --filter @kitman/mcp typecheck

FROM dev AS build
ARG TARGETARCH
USER 0
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts
RUN case "${TARGETARCH}" in amd64) target=bun-linux-x64 ;; arm64) target=bun-linux-arm64 ;; *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; esac \
  && ln -s /app/node_modules /tmp/node_modules && cd /tmp \
  && bun build --compile --bytecode --format=esm --no-compile-autoload-bunfig --target="$target" /app/apps/mcp/src/container.ts --outfile=/out/kitman-mcp
# Code Mode's secure-exec needs its native sidecar and guest sh on disk, which a compiled binary cannot resolve.
RUN cd /app/apps/mcp \
  && set -- $(bun -e "const { createRequire } = require('node:module'); const core = createRequire(require.resolve('secure-exec')).resolve('@secure-exec/core'); console.log(createRequire(core)('@secure-exec/sidecar').getSidecarPath(), require('node:path').join(core, '../../commands/sh'))") \
  && mkdir -p /out/secure-exec-commands && cp "$1" /out/secure-exec-sidecar && cp "$2" /out/secure-exec-commands/sh

FROM ${RUNTIME_IMAGE} AS runtime
WORKDIR /app
COPY --from=build --chown=1000:1000 /out/kitman-mcp /app/kitman-mcp
COPY --from=build --chown=1000:1000 /out/secure-exec-sidecar /app/secure-exec-sidecar
COPY --from=build --chown=1000:1000 /out/secure-exec-commands /app/secure-exec-commands
ENV SECURE_EXEC_SIDECAR_BIN=/app/secure-exec-sidecar SECURE_EXEC_WASM_COMMANDS_DIR=/app/secure-exec-commands
USER 1000:1000
ENTRYPOINT ["/app/kitman-mcp"]
