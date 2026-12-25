# syntax=docker/dockerfile:1.7
# container-closure: api
ARG BUN_IMAGE=oven/bun@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8
# cc, not base: the secure-exec sidecar links libgcc.
ARG RUNTIME_IMAGE=gcr.io/distroless/cc-debian12@sha256:e5d81ddde149641e2a9ba55be4545bc125c67de07508b03ba4c22e6eb0ded5aa
# Only scripts/check-migrate-out.sh sets it.
ARG MIGRATE_BUILD_PLATFORM

FROM scratch AS manifests
WORKDIR /app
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

FROM ${BUN_IMAGE} AS deps
WORKDIR /app
ENV BUN_CONFIG_NO_UPDATE_NOTIFIER=1 BUN_INSTALL_CACHE_DIR=/tmp/bun-cache CI=1
COPY --from=manifests /app ./
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts --filter @kitman/api

FROM scratch AS source
WORKDIR /app
COPY apps/api apps/api
COPY apps/mcp apps/mcp
COPY packages/agent-runtime packages/agent-runtime
COPY packages/application packages/application
COPY packages/context packages/context
COPY packages/core packages/core
COPY packages/db packages/db
COPY packages/live packages/live
COPY packages/oversight packages/oversight
COPY packages/sdk packages/sdk
COPY packages/tasks packages/tasks

# The Runner's `kitman`, which the API serves to the machines it pairs.
FROM scratch AS runner-source
WORKDIR /app
COPY apps/cli apps/cli
COPY packages/agent-runtime packages/agent-runtime

FROM deps AS dev
COPY --from=source --chown=1000:1000 /app ./
ENV NODE_ENV=development
EXPOSE 3000
USER 1000:1000
ENTRYPOINT ["bun", "--watch", "apps/api/src/index.ts"]

FROM dev AS test
USER 0
ENV NODE_ENV=test
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts
# A test reads the root .gitattributes and merges with git.
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
COPY .gitattributes ./
# scripts/test.ts, scripts/with-threads.ts and what they import.
COPY scripts/test.ts scripts/test-plan.ts scripts/test-preload.ts scripts/test-workspaces.ts scripts/with-threads.ts scripts/thread-budget.ts scripts/script.ts scripts/
RUN bun --filter @kitman/api test && bun --filter @kitman/api typecheck

# On the target platform, not $BUILDPLATFORM: bun compile does not cross-compile (ADR 0116). deps installed this
# platform's optional packages, so the binary embeds its own secure-exec sidecar.
# Not --disallow-code-generation-from-strings=strict: tried with Bun 1.5.0, the API exits at start-up with an EvalError
# because Elysia compiles its handlers with new Function.
FROM deps AS api-build
ARG TARGETARCH
COPY --from=source /app ./
COPY scripts/compile-kitman.ts scripts/
RUN case "${TARGETARCH}" in amd64) target=bun-linux-x64 ;; arm64) target=bun-linux-arm64 ;; *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; esac \
  && ln -s /app/node_modules /tmp/node_modules && cd /tmp \
  && bun /app/scripts/compile-kitman.ts /app/apps/api/src/index.ts "$target" /out/kitman-api --aot

# The Runner cross-compiles every platform from the build host; it is never trimmed, so BUN_BE_BUN=1 keeps the Bun CLI.
# Each is laid out by the start-ups a native Runner, compiled first, records.
FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS runner-build
WORKDIR /app
ENV BUN_CONFIG_NO_UPDATE_NOTIFIER=1 BUN_INSTALL_CACHE_DIR=/tmp/bun-cache CI=1
COPY --from=manifests /app ./
# Every platform's optional packages, so each binary below embeds its own secure-exec sidecar.
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts --os='*' --cpu='*'
COPY --from=source /app ./
COPY scripts/compile-kitman.ts scripts/record-runner-bytecode-order.ts scripts/
COPY --from=runner-source /app ./
ARG KITMAN_VERSION=0.0.0-dev
# The release's Environment image, by the digest scripts/platform-images.sh pushed it with.
ARG KITMAN_ENVIRONMENT_IMAGE
RUN printf 'export const kitmanVersion: string | undefined = "%s"\n' "$KITMAN_VERSION" > /app/apps/cli/src/kitman-version.ts \
  && if [ -n "$KITMAN_ENVIRONMENT_IMAGE" ]; then \
    printf 'export const releasedEnvironmentImage: string | undefined = "%s"\n' "$KITMAN_ENVIRONMENT_IMAGE" \
      > /app/packages/agent-runtime/src/environment/released-environment-image.ts; \
  fi \
  && cd /tmp \
  && bun /app/scripts/compile-kitman.ts /app/apps/cli/src/index.ts "$(bun -p '"bun-" + process.platform + "-" + process.arch')" \
    /tmp/recording/kitman --helper-scripts \
  && order="$(bun /app/scripts/record-runner-bytecode-order.ts /tmp/recording/kitman /tmp/recording)" \
  && for platform in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64; do \
    bun /app/scripts/compile-kitman.ts /app/apps/cli/src/index.ts "bun-$(echo "$platform" | sed 's/amd64/x64/')" \
      "/out/runner/kitman-${platform}" --helper-scripts --bytecode-order="$order" || exit 1; \
  done \
  && rm -r /tmp/recording \
  && cd /out/runner && sha256sum kitman-* > SHA256SUMS && echo "$KITMAN_VERSION" > VERSION

FROM ${RUNTIME_IMAGE} AS runtime
ARG KITMAN_VERSION=0.0.0-dev
ARG KITMAN_COMMIT
WORKDIR /app
COPY --from=api-build --chown=1000:1000 /out/kitman-api /app/kitman-api
COPY --from=runner-build --chown=1000:1000 /out/runner /app/runner
ENV NODE_ENV=production KITMAN_RUNNER_BINARIES_DIR=/app/runner KITMAN_VERSION=${KITMAN_VERSION} KITMAN_COMMIT=${KITMAN_COMMIT}
# Code Mode extracts its sandbox here; user 1000 has no home to cache it in.
ENV XDG_CACHE_HOME=/tmp/cache
USER 1000:1000
EXPOSE 3000
ENTRYPOINT ["/app/kitman-api"]

# The release's official Kits: built here, held by the migrate image. release:migrate's steps are bundled, so the image
# carries them, the migrations and the builds, not the toolchain.
# Built natively, not under QEMU: /out is platform-independent, which scripts/check-migrate-out.sh checks.
FROM --platform=${MIGRATE_BUILD_PLATFORM:-$BUILDPLATFORM} ${BUN_IMAGE} AS migrate-build
WORKDIR /app
ENV BUN_CONFIG_NO_UPDATE_NOTIFIER=1 BUN_INSTALL_CACHE_DIR=/tmp/bun-cache CI=1
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=manifests /app ./
COPY --from=source /app ./
ARG KITMAN_VERSION=0.0.0-dev
COPY packages/skill packages/skill
COPY kits kits
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts --filter @kitman/api --filter './kits/*' \
  && KITMAN_VERSION="$KITMAN_VERSION" bun apps/api/scripts/build-kits.ts \
  && for entry in packages/db/src/migrate.main.ts apps/api/scripts/store-kits.ts packages/application/src/rewrap-secrets.main.ts packages/application/src/redact-failure-summaries.main.ts; do \
    bun build --production --keep-names --target=bun --format=esm "$entry" --outfile="/out/${entry%.ts}.js" || exit 1; \
  done \
  && cp -r packages/db/drizzle /out/packages/db/drizzle \
  && cp -r apps/api/dist /out/apps/api/dist

FROM scratch AS migrate-out
COPY --from=migrate-build /out /

FROM ${BUN_IMAGE} AS migrate
WORKDIR /app
COPY --from=migrate-build --chown=1000:1000 /out /app
USER 1000:1000
# release:migrate, in its order.
ENTRYPOINT ["/bin/sh", "-ec", "bun packages/db/src/migrate.main.js && bun apps/api/scripts/store-kits.js && bun packages/application/src/rewrap-secrets.main.js && bun packages/application/src/redact-failure-summaries.main.js"]
