# syntax=docker/dockerfile:1.7
# container-closure: cli
ARG BUN_IMAGE=oven/bun@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d

FROM ${BUN_IMAGE} AS deps
WORKDIR /app
ENV BUN_CONFIG_NO_UPDATE_NOTIFIER=1 BUN_INSTALL_CACHE_DIR=/tmp/bun-cache CI=1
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
# Production dependencies only: the runner image ships these; the test stage adds the rest.
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts --production --filter @kitman-sh/cli

FROM deps AS dev
COPY --chown=1000:1000 apps/cli apps/cli
COPY --chown=1000:1000 apps/mcp apps/mcp
COPY --chown=1000:1000 packages/agent-runtime packages/agent-runtime
COPY --chown=1000:1000 packages/core packages/core
COPY --chown=1000:1000 packages/live packages/live
COPY --chown=1000:1000 packages/oversight packages/oversight
COPY --chown=1000:1000 packages/sdk packages/sdk
COPY --chown=1000:1000 packages/tasks packages/tasks
WORKDIR /app/apps/cli
USER 1000:1000
ENTRYPOINT ["bun", "src/index.ts"]

FROM dev AS test
USER 0
WORKDIR /app
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts
RUN bun --filter @kitman-sh/cli test && bun --filter @kitman-sh/cli typecheck

FROM dev AS runtime

FROM runtime AS runner
ARG KITMAN_VERSION=0.0.0-dev
RUN printf 'export const kitmanVersion: string | undefined = "%s"\n' "$KITMAN_VERSION" > src/kitman-version.ts
ENV KITMAN_RUNNER_PLATFORM=linux
ENTRYPOINT ["bun", "src/index.ts", "runner", "start"]

FROM deps AS runner-package
COPY --chown=1000:1000 apps/cli apps/cli
COPY --chown=1000:1000 apps/mcp apps/mcp
COPY --chown=1000:1000 packages/agent-runtime packages/agent-runtime
COPY --chown=1000:1000 packages/core packages/core
COPY --chown=1000:1000 packages/live packages/live
COPY --chown=1000:1000 packages/oversight packages/oversight
COPY --chown=1000:1000 packages/sdk packages/sdk
COPY --chown=1000:1000 packages/tasks packages/tasks
COPY --chown=1000:1000 release/runner release/runner
COPY --chown=1000:1000 scripts/compile-kitman.ts scripts/
ARG RUNNER_OS=linux
ARG RUNNER_ARCH
ENV RUNNER_OS=${RUNNER_OS} RUNNER_ARCH=${RUNNER_ARCH}
# The target's secure-exec sidecar, which the compiled kitman embeds.
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts --production \
  --filter @kitman-sh/cli --os="$RUNNER_OS" --cpu="$(echo "$RUNNER_ARCH" | sed 's/amd64/x64/')"
USER 1000:1000
ENTRYPOINT ["bun", "run", "release/runner/build-package.ts"]
