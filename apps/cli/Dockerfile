# syntax=docker/dockerfile:1.7
# container-closure: cli
ARG BUN_IMAGE=oven/bun@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8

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
# The test and typecheck scripts run through these.
COPY scripts/script.ts scripts/test.ts scripts/test-plan.ts scripts/test-preload.ts scripts/test-workspaces.ts scripts/thread-budget.ts scripts/with-threads.ts scripts/
# The verify tests run git and make.
RUN apt-get update && apt-get install -y --no-install-recommends git make && rm -rf /var/lib/apt/lists/*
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
COPY --chown=1000:1000 scripts/compile-kitman.ts scripts/record-runner-bytecode-order.ts scripts/
ARG RUNNER_OS=linux
ARG RUNNER_ARCH
ENV RUNNER_OS=${RUNNER_OS} RUNNER_ARCH=${RUNNER_ARCH}
# Every platform's secure-exec sidecar: the build compiles a Runner for this host to record on, and one for the target.
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts --production \
  --filter @kitman-sh/cli --os='*' --cpu='*'
# A cross-compile downloads the target's Bun into the working directory first.
RUN chown 1000:1000 /app
USER 1000:1000
ENTRYPOINT ["bun", "run", "release/runner/build-package.ts"]
