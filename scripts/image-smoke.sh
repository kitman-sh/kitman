#!/usr/bin/env bash
# Starts a release's api, worker, web and migrate images against a disposable Postgres, and its site, Environment and Runner
# images, on this machine's architecture:
#   scripts/image-smoke.sh <api image> <worker image> <web image> <site image> <migrate image> <environment image> <runner image>
# Run it from the checkout the images were built from, after `bun install`. It needs docker.
set -euo pipefail

[ "$#" = 7 ] || { echo "usage: scripts/image-smoke.sh <api> <worker> <web> <site> <migrate> <environment> <runner>" >&2; exit 2; }
api="$1" worker="$2" web="$3" site="$4" migrate="$5" environment="$6" runner="$7"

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
    for container in api worker web site environment runner; do
      docker container inspect "${network}-${container}" >/dev/null 2>&1 && docker logs --tail 50 "${network}-${container}" 2>&1
    done
  fi
  docker rm -f -v "${network}-postgres" "${network}-api" "${network}-worker" "${network}-web" "${network}-site" "${network}-environment" "${network}-runner" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

wait_for() {
  local what="$1" deadline=$((SECONDS + 120)); shift
  until "$@" >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$deadline" ] || fail "${what} did not pass"
    sleep 0.5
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

check_site() {
  docker run -d --name "${network}-site" --network "$network" "$site" >/dev/null
  wait_for "site GET /, a guide, its Markdown and its share image" docker exec "${network}-site" bun -e '
    for (const path of ["/", "/docs/loops/build", "/docs/loops/build.md", "/og/docs/loops/build.png"])
      if ((await fetch(`http://127.0.0.1:3000${path}`)).status !== 200) process.exit(1)'
  docker exec "${network}-site" bun -e 'await Bun.write(Bun.stdout, await fetch("http://127.0.0.1:3000/compose.yml"))' \
    | cmp - docker/self-host/compose.yml || fail "the site serves another compose.yml than the repository's"
  echo "image-smoke: site compose.yml passed"
}

check_environment() {
  # A container, not the microVM it is for, which not every CI machine can start.
  docker run -d --init --privileged --name "${network}-environment" -v /var/lib/docker "$environment" >/dev/null
  wait_for "environment kitman-environment-ready" docker exec "${network}-environment" kitman-environment-ready
  local alpine=mirror.gcr.io/library/alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
  docker exec "${network}-environment" sh -ec 'docker run --rm "$1" true; git lfs version; mise --version' sh "$alpine" \
    || fail "docker, git lfs or mise failed in the environment image"
  echo "image-smoke: environment tools passed"
}

check_runner() {
  # As deploy/kubernetes runs it, with no pairing code yet.
  docker run -d --name "${network}-runner" --read-only --cap-drop ALL --security-opt no-new-privileges \
    --tmpfs /tmp --tmpfs /run/kitman:mode=1777 --tmpfs /home/kitman:mode=1777 \
    -e KITMAN_POD_NAME=kitman-runner-0 -e KITMAN_API_URL=http://localhost:3000 "$runner" >/dev/null
  wait_for "runner waits for a pairing code" sh -c 'docker logs "$1" 2>&1 | grep -q "no pairing code under 0"' sh "${network}-runner"
  docker exec "${network}-runner" sh -ec 'herdr-core --version; git lfs version; kitman --version' \
    || fail "herdr-core, git lfs or kitman failed in the runner image"
  echo "image-smoke: runner tools passed"
}

check_api() {
  wait_for "api --healthcheck" docker exec "${network}-api" /app/kitman-api --healthcheck
  wait_for "api --code-mode-check" docker exec "${network}-api" /app/kitman-api --code-mode-check
  docker cp "${network}-api:/app/runner/kitman-linux-${arch}" "$work/kitman"
  bun scripts/code-mode-smoke.ts "$work/kitman" || fail "Code Mode failed in kitman-linux-${arch}"
  echo "image-smoke: api code-mode-smoke passed"
}

check_worker() {
  wait_for "worker --readiness" docker exec "${network}-worker" /app/kitman-worker --readiness
}

check_web() {
  wait_for "web GET /login" docker exec "${network}-web" \
    bun -e 'process.exit((await fetch("http://127.0.0.1:3000/login")).status === 200 ? 0 : 1)'
}

check_app_stack() {
  local postgres pids=() names=() pull_pids=() pull_names=() name_image i status=0 pull_status=0
  # Overlap pulling the app images with Postgres startup and migrate.
  for name_image in "api:${api}" "worker:${worker}" "web:${web}"; do
    docker pull --quiet "${name_image#*:}" >/dev/null &
    pull_pids+=("$!") pull_names+=("${name_image%%:*}")
  done

  postgres="$(scripts/pull-postgres.sh)" || fail "no Postgres image"
  docker run -d --name "${network}-postgres" --network "$network" \
    -e POSTGRES_USER=kitman -e POSTGRES_PASSWORD=kitman -e POSTGRES_DB=kitman \
    "$postgres" -c fsync=off -c full_page_writes=off >/dev/null
  # Over TCP: the server the image runs while it initialises listens only on its socket.
  wait_for postgres docker exec "${network}-postgres" pg_isready -h 127.0.0.1 -U kitman -d kitman
  docker run --rm "${smoke_env[@]}" "$migrate" || fail "migrate failed"

  for i in "${!pull_pids[@]}"; do
    if ! wait "${pull_pids[$i]}"; then
      echo "image-smoke: ${pull_names[$i]} pull failed" >&2
      pull_status=1
    fi
  done
  [ "$pull_status" -eq 0 ] || return 1

  docker run -d --name "${network}-api" "${smoke_env[@]}" "$api" >/dev/null
  docker run -d --name "${network}-worker" "${smoke_env[@]}" "$worker" >/dev/null
  docker run -d --name "${network}-web" --network "$network" -e "NUXT_KITMAN_API_SERVER_URL=http://${network}-api:3000" "$web" >/dev/null

  ( set -euo pipefail; check_api ) &
  pids+=("$!") names+=("api")
  ( set -euo pipefail; check_worker ) &
  pids+=("$!") names+=("worker")
  ( set -euo pipefail; check_web ) &
  pids+=("$!") names+=("web")

  for i in "${!pids[@]}"; do
    if ! wait "${pids[$i]}"; then
      echo "image-smoke: ${names[$i]} check failed" >&2
      status=1
    fi
  done
  [ "$status" -eq 0 ]
}

pids=()
names=()
( set -euo pipefail; check_app_stack ) &
pids+=("$!") names+=("app-stack")
( set -euo pipefail; check_site ) &
pids+=("$!") names+=("site")
( set -euo pipefail; check_environment ) &
pids+=("$!") names+=("environment")
( set -euo pipefail; check_runner ) &
pids+=("$!") names+=("runner")

status=0
for i in "${!pids[@]}"; do
  if ! wait "${pids[$i]}"; then
    echo "image-smoke: ${names[$i]} failed" >&2
    status=1
  fi
done
[ "$status" -eq 0 ] || exit 1
echo "image-smoke: ${arch} passed"
