# syntax=docker/dockerfile:1.7
# container-closure: web
ARG BUN_IMAGE=oven/bun@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8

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
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts

FROM scratch AS source
WORKDIR /app
COPY apps/api apps/api
COPY apps/web apps/web
COPY packages/core packages/core
COPY packages/live packages/live
COPY packages/sdk packages/sdk
COPY packages/tasks packages/tasks

FROM deps AS dev-web
COPY --from=source --chown=1000:1000 /app ./
RUN mkdir -p /app/apps/web/node_modules/.cache && chown -R 1000:1000 /app/apps/web/node_modules/.cache
ENV NODE_ENV=development
EXPOSE 3000
USER 1000:1000
ENTRYPOINT ["bun", "--filter", "@kitman/web", "dev", "--host", "0.0.0.0", "--port", "3000"]

FROM dev-web AS test
USER 0
# The install skipped postinstall, so generate the .nuxt types the tests and typecheck load.
RUN cd apps/web && bunx nuxt prepare
RUN bun --filter @kitman/web test && bun --filter @kitman/web typecheck

FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS build
WORKDIR /app
ENV BUN_CONFIG_NO_UPDATE_NOTIFIER=1 BUN_INSTALL_CACHE_DIR=/tmp/bun-cache CI=1
COPY --from=manifests /app ./
RUN --mount=type=cache,target=/tmp/bun-cache bun install --frozen-lockfile --ignore-scripts
COPY --from=source /app ./
ENV NODE_ENV=production
RUN bun --filter @kitman/web build

# bun compile cannot cross-compile, so only this stage runs on the target platform.
FROM ${BUN_IMAGE} AS compile
WORKDIR /app/.output
COPY --from=build /app/apps/web/.output ./
# Nitro reads public from ../public beside import.meta.url, which in the binary is /$bunfs/root, so public is embedded.
RUN bun compile --trim --production --keep-names --asset public server/index.mjs --outfile /out/kitman-web

# The smoke drives GET /login with this image's bun.
FROM ${BUN_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production NITRO_HOST=0.0.0.0 NITRO_PORT=3000
COPY --from=compile --chown=1000:1000 /out/kitman-web /app/kitman-web
EXPOSE 3000
USER 1000:1000
ENTRYPOINT ["/app/kitman-web"]
