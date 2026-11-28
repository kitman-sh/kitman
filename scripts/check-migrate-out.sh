#!/usr/bin/env bash
# Checks that migrate-build's /out, built natively, matches the same stage built for linux/arm64 under QEMU byte for byte.
set -euo pipefail

# Not kitman-images: release image builds use it.
builder="${KITMAN_MIGRATE_CHECK_BUILDER:-kitman-migrate-check}"
docker buildx inspect "$builder" >/dev/null 2>&1 \
  || docker buildx create --name "$builder" --driver docker-container --bootstrap >/dev/null
root="$(cd "$(dirname "$0")/.." && pwd)"
version="$(git -C "$root" describe --tags --always)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

build_out() {
  local name="$1"; shift
  docker buildx build --builder "$builder" --platform linux/arm64 --provenance=false --sbom=false \
    --build-arg "KITMAN_VERSION=${version}" "$@" \
    -f "$root/apps/api/Dockerfile" --target migrate-out --output "type=local,dest=$work/$name" "$root"
  (cd "$work/$name" && find . -type f -print0 | sort -z | xargs -0 sha256sum) > "$work/$name.sha256"
}

build_out native
build_out arm64 --build-arg MIGRATE_BUILD_PLATFORM=linux/arm64

diff "$work/native.sha256" "$work/arm64.sha256" \
  || { echo "check-migrate-out: /out differs between the native and the arm64 build" >&2; exit 1; }
echo "check-migrate-out: /out matches across $(wc -l < "$work/native.sha256") files" >&2
