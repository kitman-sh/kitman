# syntax=docker/dockerfile:1.7
# The default Environment image with what Kitman's own checks need beside it, as .github/actions/platform installs it for
# CI. scripts/benchmark-environments.ts builds it and gives ENVIRONMENT_IMAGE.
ARG ENVIRONMENT_IMAGE
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS bun

FROM ${ENVIRONMENT_IMAGE}
USER root
RUN apt-get update \
  && apt-get install -y --no-install-recommends jq make \
  && rm -rf /var/lib/apt/lists/*

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx

# CI pins herdr-core for this architecture alone.
RUN [ "$(uname -m)" = x86_64 ] || { echo "Kitman's own checks need an x86_64 machine" >&2; exit 1; }
ARG HERDR_CORE_VERSION=0.1.23
ARG HERDR_CORE_SHA256=c2779a183d8dae5183e08a3492b7fcb24e95d5da26386428365a884a9c02066d
RUN curl -fsSL --retry 3 -o /tmp/herdr-core.tar.gz "https://releases.herdr.dev/core/$HERDR_CORE_VERSION/herdr-core-linux-x86_64.tar.gz" \
  && echo "$HERDR_CORE_SHA256  /tmp/herdr-core.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/herdr-core.tar.gz -C /usr/local/bin herdr-core \
  && rm /tmp/herdr-core.tar.gz
USER kitman
