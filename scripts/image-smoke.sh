#!/usr/bin/env bash
# Starts a release's api, worker, web and migrate images against a disposable Postgres, on this machine's architecture:
#   scripts/image-smoke.sh <api image> <worker image> <web image> <migrate image>
# Run it from the checkout the images were built from, after `bun install`. It needs docker.
set -euo pipefail

[ "$#" = 4 ] || { echo "usage: scripts/image-smoke.sh <api> <worker> <web> <migrate>" >&2; exit 2; }
api="$1" worker="$2" web="$3" migrate="$4"

case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) echo "image-smoke: unsupported machine $(uname -m)" >&2; exit 2 ;;
esac

fail() { echo "image-smoke: $*" >&2; exit 1; }

work="$(mktemp -d)"
network="kitman-smoke-$$"
cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    for container in api worker web; do
      docker container inspect "${network}-${container}" >/dev/null 2>&1 && docker logs --tail 50 "${network}-${container}" 2>&1
    done
  fi
  docker rm -f -v "${network}-postgres" "${network}-api" "${network}-worker" "${network}-web" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

wait_for() {
  local what="$1" deadline=$((SECONDS + 120)); shift
  until "$@" >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$deadline" ] || fail "${what} did not pass"
    sleep 2
  done
  echo "image-smoke: ${what} passed"
}

docker network create "$network" >/dev/null
smoke_env=(
  --network "$network"
  -e "POSTGRES_URL=postgres://kitman:kitman@${network}-postgres:5432/kitman"
  -e "KITMAN_SECRET_KEYRING=smoke:$(head -c 32 /dev/urandom | base64)"
  -e "BETTER_AUTH_SECRET=$(head -c 32 /dev/urandom | base64)"
  -e BETTER_AUTH_URL=http://localhost:3000
  -e KITMAN_ASSET_LOCAL_DIR=/tmp/kitman-assets
)
docker run -d --name "${network}-postgres" --network "$network" \
  -e POSTGRES_USER=kitman -e POSTGRES_PASSWORD=kitman -e POSTGRES_DB=kitman \
  pgvector/pgvector:0.8.7-pg18@sha256:2358fcba361ed2233a5ed81b5fe4ca779ccb304120ce531a3bf51c0ed7e2bc11 >/dev/null
# Over TCP: the server the image runs while it initialises listens only on its socket.
wait_for postgres docker exec "${network}-postgres" pg_isready -h 127.0.0.1 -U kitman -d kitman
docker run --rm "${smoke_env[@]}" "$migrate" || fail "migrate failed"

docker run -d --name "${network}-api" "${smoke_env[@]}" "$api" >/dev/null
wait_for "api --healthcheck" docker exec "${network}-api" /app/kitman-api --healthcheck
wait_for "api --code-mode-check" docker exec "${network}-api" /app/kitman-api --code-mode-check
docker cp "${network}-api:/app/runner/kitman-linux-${arch}" "$work/kitman"
bun scripts/code-mode-smoke.ts "$work/kitman" || fail "Code Mode failed in kitman-linux-${arch}"

docker run -d --name "${network}-worker" "${smoke_env[@]}" "$worker" >/dev/null
wait_for "worker --readiness" docker exec "${network}-worker" /app/kitman-worker --readiness

docker run -d --name "${network}-web" --network "$network" -e "NUXT_KITMAN_API_SERVER_URL=http://${network}-api:3000" "$web" >/dev/null
wait_for "web GET /login" docker exec "${network}-web" \
  bun -e 'process.exit((await fetch("http://127.0.0.1:3000/login")).status === 200 ? 0 : 1)'
echo "image-smoke: ${arch} passed"
