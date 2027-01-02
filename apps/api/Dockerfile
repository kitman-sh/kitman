# syntax=docker/dockerfile:1.7
# container-closure: api
ARG BUN_IMAGE=oven/bun@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d
# cc, not base: the secure-exec sidecar links libgcc.
ARG RUNTIME_IMAGE=gcr.io/distroless/cc-debian12@sha256:e5d81ddde149641e2a9ba55be4545bc125c67de07508b03ba4c22e6eb0ded5aa
# trixie-slim: smolvm and herdr-core need glibc.
ARG RUNNER_BASE_IMAGE=debian@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
# Only scripts/check-migrate-out.sh sets it.
ARG MIGRATE_BUILD_PLATFORM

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
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts
RUN bun --filter @kitman/api test && bun --filter @kitman/api typecheck

FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS runner-build
WORKDIR /app
ENV BUN_CONFIG_NO_UPDATE_NOTIFIER=1 BUN_INSTALL_CACHE_DIR=/tmp/bun-cache CI=1
COPY --from=manifests /app ./
# The optional packages of each platform below, so each binary embeds its own secure-exec sidecar. The packages of every
# workspace for every platform would be five times as much.
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts \
  --filter @kitman-sh/cli --os=linux --os=darwin --cpu=x64 --cpu=arm64
COPY --from=source /app ./
COPY scripts/compile-kitman.ts scripts/
COPY --from=runner-source /app ./
ARG KITMAN_VERSION=0.0.0-dev
# The release's Environment image, by the digest scripts/platform-images.sh pushed it with.
ARG KITMAN_ENVIRONMENT_IMAGE
RUN printf 'export const kitmanVersion: string | undefined = "%s"\n' "$KITMAN_VERSION" > /app/apps/cli/src/kitman-version.ts \
  && if [ -n "$KITMAN_ENVIRONMENT_IMAGE" ]; then \
    printf 'export const releasedEnvironmentImage: string | undefined = "%s"\n' "$KITMAN_ENVIRONMENT_IMAGE" \
      > /app/packages/agent-runtime/src/environment/released-environment-image.ts; \
  fi \
  && ln -s /app/node_modules /tmp/node_modules \
  && mkdir -p /out/runner \
  && cd /tmp \
  && pids="" \
  && for platform in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64; do \
    bun /app/scripts/compile-kitman.ts /app/apps/cli/src/index.ts "bun-$(echo "$platform" | sed 's/amd64/x64/')" \
      "/out/runner/kitman-${platform}" --helper-scripts & \
    pids="$pids $!"; \
  done \
  && status=0 \
  && for pid in $pids; do wait "$pid" || status=1; done \
  && [ "$status" -eq 0 ] \
  && cd /out/runner && sha256sum kitman-* > SHA256SUMS && echo "$KITMAN_VERSION" > VERSION

FROM scratch AS runner-out
COPY --from=runner-build /out/runner /out/runner

FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS build
WORKDIR /app
ENV BUN_CONFIG_NO_UPDATE_NOTIFIER=1 BUN_INSTALL_CACHE_DIR=/tmp/bun-cache CI=1
ARG TARGETARCH
COPY --from=manifests /app ./
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts \
  --filter @kitman/api --os=linux --cpu="$(echo "$TARGETARCH" | sed 's/amd64/x64/')"
COPY --from=source /app ./
COPY scripts/compile-kitman.ts scripts/
RUN case "${TARGETARCH}" in amd64) target=bun-linux-x64 ;; arm64) target=bun-linux-arm64 ;; *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; esac \
  && ln -s /app/node_modules /tmp/node_modules && cd /tmp \
  && bun /app/scripts/compile-kitman.ts /app/apps/api/src/index.ts "$target" /out/kitman-api

FROM ${RUNTIME_IMAGE} AS runtime
ARG KITMAN_VERSION=0.0.0-dev
ARG KITMAN_COMMIT
WORKDIR /app
COPY --from=build --chown=1000:1000 /out/kitman-api /app/kitman-api
COPY --from=runner-build --chown=1000:1000 /out/runner /app/runner
ENV NODE_ENV=production KITMAN_RUNNER_BINARIES_DIR=/app/runner KITMAN_VERSION=${KITMAN_VERSION} KITMAN_COMMIT=${KITMAN_COMMIT}
# Code Mode extracts its sandbox here; user 1000 has no home to cache it in.
ENV XDG_CACHE_HOME=/tmp/cache
USER 1000:1000
EXPOSE 3000
ENTRYPOINT ["/app/kitman-api"]

# A Runner with its Engine and Egress in one container, as deploy/kubernetes runs it.
FROM ${RUNNER_BASE_IMAGE} AS runner
ARG TARGETARCH
ARG HERDR_CORE_VERSION=0.1.23
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git git-lfs openssh-client procps tini \
  && rm -rf /var/lib/apt/lists/* \
  && case "$TARGETARCH" in \
    amd64) arch=x86_64 sha256=c2779a183d8dae5183e08a3492b7fcb24e95d5da26386428365a884a9c02066d ;; \
    arm64) arch=aarch64 sha256=7ea2d4a3ed1d5b8b93331f72666aabf6e219dc73c1791a84ab4ff4a6ef93483d ;; \
    *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
  esac \
  && curl -fsSL --retry 3 -o /tmp/herdr-core.tar.gz "https://releases.herdr.dev/core/$HERDR_CORE_VERSION/herdr-core-linux-$arch.tar.gz" \
  && echo "$sha256  /tmp/herdr-core.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/herdr-core.tar.gz -C /usr/local/bin herdr-core \
  && rm /tmp/herdr-core.tar.gz \
  && groupadd --gid 1000 kitman \
  && useradd --uid 1000 --gid 1000 --create-home kitman
COPY --from=runner-build --chmod=0755 /out/runner/kitman-linux-${TARGETARCH} /usr/local/bin/kitman
ENV HOME=/home/kitman
USER 1000:1000
WORKDIR /home/kitman
# tini reaps the VMs, which outlive the Engine that started them.
ENTRYPOINT ["tini", "--", "kitman", "runner", "pod"]

# The release's official Kits: built here, held by the migrate image. release:migrate's steps are bundled, so the image
# carries them, the migrations and the builds, not the toolchain.
# Built natively, not under QEMU: /out is platform-independent, which scripts/check-migrate-out.sh checks.
FROM --platform=${MIGRATE_BUILD_PLATFORM:-$BUILDPLATFORM} ${BUN_IMAGE} AS migrate-build
WORKDIR /app
ENV BUN_CONFIG_NO_UPDATE_NOTIFIER=1 BUN_INSTALL_CACHE_DIR=/tmp/bun-cache CI=1
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=manifests /app ./
COPY kits/go-to-market/package.json kits/go-to-market/package.json
COPY kits/software-engineering/package.json kits/software-engineering/package.json
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts --filter @kitman/api --filter './kits/*'
COPY --from=source /app ./
COPY packages/skill packages/skill
COPY kits kits
ARG KITMAN_VERSION=0.0.0-dev
RUN KITMAN_VERSION="$KITMAN_VERSION" bun apps/api/scripts/build-kits.ts \
  && for entry in packages/db/src/migrate.main.ts apps/api/scripts/store-kits.ts packages/application/src/rewrap-secrets.main.ts packages/application/src/redact-failure-summaries.main.ts packages/application/src/signals-catch-up.main.ts; do \
    bun build --target=bun --format=esm "$entry" --outfile="/out/${entry%.ts}.js" || exit 1; \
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
ENTRYPOINT ["/bin/sh", "-ec", "bun packages/db/src/migrate.main.js && bun apps/api/scripts/store-kits.js && bun packages/application/src/rewrap-secrets.main.js && bun packages/application/src/redact-failure-summaries.main.js && bun packages/application/src/signals-catch-up.main.js"]
