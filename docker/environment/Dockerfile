# syntax=docker/dockerfile:1.7
# The Environment a project gets when it names no image: Docker, Git LFS and mise on Debian, and no project toolchain.
# scripts/platform-images.sh builds it.
FROM debian:stable-slim@sha256:09afc6087a444deec19abd798c3329eb75ced50e45e37455e4fe638ef4bc84db

# mise's Node.js needs libatomic1 and libstdc++6 to run, and a measure's peak memory needs time.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl dnsmasq-base git git-lfs iproute2 iptables libatomic1 libstdc++6 sudo time \
  && rm -rf /var/lib/apt/lists/* \
  && git lfs install --system --skip-repo

ADD --chmod=644 --checksum=sha256:1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570 \
  https://download.docker.com/linux/debian/gpg /etc/apt/keyrings/docker.asc
RUN . /etc/os-release \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $VERSION_CODENAME stable" >/etc/apt/sources.list.d/docker.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends containerd.io docker-buildx-plugin docker-ce docker-ce-cli docker-compose-plugin \
  && rm -rf /var/lib/apt/lists/*

ARG TARGETARCH
ARG MISE_VERSION=2026.12.17
ARG MISE_SHA256_AMD64=ac8c8d3859655706a4c3961d36371f81f6fed945150c87162c17050894783db8
ARG MISE_SHA256_ARM64=c1a0fa92aa8002c79511d26115eefe2663451b315323ba7107631e388d30f9ec
RUN case "$TARGETARCH" in \
    amd64) arch=x64 sha256=$MISE_SHA256_AMD64 ;; \
    arm64) arch=arm64 sha256=$MISE_SHA256_ARM64 ;; \
    *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
  esac \
  && curl -fsSL --retry 3 -o /usr/local/bin/mise "https://github.com/jdx/mise/releases/download/v$MISE_VERSION/mise-v$MISE_VERSION-linux-$arch" \
  && echo "$sha256  /usr/local/bin/mise" | sha256sum -c - \
  && chmod 755 /usr/local/bin/mise

RUN useradd --create-home --uid 1000 --user-group --groups docker --shell /bin/bash kitman \
  && mkdir /etc/kitman /etc/mise
COPY --chmod=644 dnsmasq.conf resolv.conf /etc/kitman/
COPY --chmod=644 mise.toml /etc/mise/config.toml
COPY --chmod=644 mise-shims.sh /etc/profile.d/mise-shims.sh
COPY --chmod=440 sudoers /etc/sudoers.d/kitman-environment
COPY --chmod=755 kitman-environment /usr/local/sbin/
COPY --chmod=755 kitman-environment-ready /usr/local/bin/

USER kitman
WORKDIR /home/kitman
ENV PATH=/home/kitman/.local/share/mise/shims:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ENTRYPOINT ["sudo", "-n", "/usr/local/sbin/kitman-environment"]
