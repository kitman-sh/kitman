#!/usr/bin/env bash
# Builds the Environment image of a project that names none, docker/environment:
#   scripts/platform-images.sh archive <file.tar>
#     for this machine, as the archive a checkout's Runner and the tests boot.
#   scripts/platform-images.sh publish <repository> <directory> [docker buildx build options]
#     for amd64 and arm64, pushed by digest, with no tag. It writes `environment`, the image by its digest, and
#     `environment-artifacts.json`, its artifacts for scripts/platform-release.ts, to <directory>. It needs jq and a
#     buildx builder that builds both platforms.
#   scripts/platform-images.sh content-hash
#     prints a deterministic sha256 hex digest of all files in docker/environment and this script.
#   scripts/platform-images.sh reuse-if-present <repository> <tag> <directory>
#     inspects <repository>:<tag>; if present and valid for both architectures with attestations, writes `environment`
#     and `environment-artifacts.json` to <directory>. Exits non-zero otherwise.
#   scripts/platform-images.sh publish-arch <repository> <arch> <directory> [docker buildx build options]
#     builds a single native platform (amd64 or arm64) with attestations, pushes it by digest, and writes
#     `digest-<arch>` to <directory>.
#   scripts/platform-images.sh merge <repository> <directory> <amd64-digest> <arm64-digest> <tag> [extra tags...]
#     combines the per-arch digest indexes into a multi-platform index tagged with each supplied tag, and writes
#     `environment` and `environment-artifacts.json` to <directory>.
set -euo pipefail

usage() {
  echo "usage: scripts/platform-images.sh archive <file.tar> | publish <repository> <directory> [options] | content-hash | reuse-if-present <repository> <tag> <directory> | publish-arch <repository> <arch> <directory> [options] | merge <repository> <directory> <amd64-digest> <arm64-digest> <tag> [extra tags...]" >&2
  exit 2
}

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
context="$repo_root/docker/environment"

content_hash() {
  (
    cd "$repo_root"
    {
      find docker/environment -type f | LC_ALL=C sort
      echo "scripts/platform-images.sh"
    } | while IFS= read -r file; do
      printf '%s\t%s\n' "$file" "$(sha256sum "$file" | awk '{print $1}')"
    done | sha256sum | awk '{print $1}'
  )
}

write_artifacts() {
  local repository="$1" directory="$2" digest="$3" index_file="${4:-}" index architecture image attestation

  manifest() { docker buildx imagetools inspect --raw "${repository}@$1"; }
  if [ -n "$index_file" ]; then
    index="$(cat "$index_file")"
  else
    index="$(manifest "$digest")"
  fi

  for architecture in amd64 arm64; do
    image="$(jq -er --arg architecture "$architecture" \
      '.manifests[] | select(.platform.os == "linux" and .platform.architecture == $architecture) | .digest' <<<"$index")"
    attestation="$(jq -er --arg image "$image" \
      '.manifests[] | select(.annotations["vnd.docker.reference.digest"] == $image) | .digest' <<<"$index")"
    jq -en --arg architecture "$architecture" --arg image "$image" \
      --argjson content "$(manifest "$image")" --argjson attestation "$(manifest "$attestation")" '
      def hex: ltrimstr("sha256:");
      def statement($type): [$attestation.layers[]
        | select(.annotations["in-toto.io/predicate-type"] | startswith($type)) | .digest | hex]
        | first // error("the \($architecture) image has no \($type) attestation");
      {
        component: "environment",
        architecture: $architecture,
        imageDigest: ($image | hex),
        imageSize: ([$content.config.size, $content.layers[].size] | add),
        sbomDigest: statement("https://spdx.dev/"),
        provenanceDigest: statement("https://slsa.dev/provenance/")
      }'
  done | jq -es 'if length == 2 then . else error("an architecture is missing") end' >"$directory/environment-artifacts.json"
}

archive() {
  # Not local: the trap runs once this function is gone.
  file="$1" tag="kitman-environment:archive-$$"
  mkdir -p "$(dirname "$file")"
  trap 'docker image rm "$tag" >/dev/null 2>&1 || true; rm -f "$file.partial"' EXIT
  docker buildx build --load --provenance=false --tag "$tag" "$context"
  # The Engine reads it whole several times at each start from a snapshot.
  docker save "$tag" | gzip -1n >"$file.partial"
  mv "$file.partial" "$file"
}

publish() {
  local repository="$1" directory="$2" digest
  shift 2
  mkdir -p "$directory"
  rm -f "$directory/environment" "$directory/environment-artifacts.json"

  docker buildx build --platform linux/amd64,linux/arm64 --sbom=true --provenance=mode=max \
    --output "type=image,name=${repository},push-by-digest=true,name-canonical=true,push=true" \
    --metadata-file "$directory/environment-metadata.json" "$@" "$context"
  digest="$(jq -er '.["containerimage.digest"]' "$directory/environment-metadata.json")"

  write_artifacts "$repository" "$directory" "$digest"
  echo "${repository}@${digest}" >"$directory/environment"
}

reuse_if_present() {
  local repository="$1" tag="$2" directory="$3" raw_file digest
  mkdir -p "$directory"
  rm -f "$directory/environment" "$directory/environment-artifacts.json"
  raw_file="$directory/.environment-index-$$.json"

  if ! docker buildx imagetools inspect --raw "${repository}:${tag}" >"$raw_file" 2>/dev/null; then
    rm -f "$raw_file"
    return 1
  fi
  digest="sha256:$(sha256sum "$raw_file" | awk '{print $1}')"

  if ! (set -euo pipefail; write_artifacts "$repository" "$directory" "$digest" "$raw_file"); then
    rm -f "$raw_file" "$directory/environment" "$directory/environment-artifacts.json"
    return 1
  fi
  rm -f "$raw_file"
  echo "${repository}@${digest}" >"$directory/environment"
}

publish_arch() {
  local repository="$1" arch="$2" directory="$3" digest
  shift 3
  case "$arch" in
    amd64 | arm64) ;;
    *) echo "platform-images: unsupported architecture: $arch" >&2; exit 2 ;;
  esac
  mkdir -p "$directory"
  rm -f "$directory/digest-${arch}" "$directory/environment-${arch}-metadata.json"

  docker buildx build --platform "linux/${arch}" --sbom=true --provenance=mode=max \
    --output "type=image,name=${repository},push-by-digest=true,name-canonical=true,push=true" \
    --metadata-file "$directory/environment-${arch}-metadata.json" "$@" "$context"
  digest="$(jq -er '.["containerimage.digest"]' "$directory/environment-${arch}-metadata.json")"
  echo "$digest" >"$directory/digest-${arch}"
}

merge() {
  local repository="$1" directory="$2" amd64_digest="$3" arm64_digest="$4" tag digest
  shift 4
  mkdir -p "$directory"
  rm -f "$directory/environment" "$directory/environment-artifacts.json" "$directory/environment-metadata.json"

  local tag_args=()
  for tag in "$@"; do
    case "$tag" in
      *:* | *@*) tag_args+=(--tag "$tag") ;;
      *) tag_args+=(--tag "${repository}:${tag}") ;;
    esac
  done
  if [ "${#tag_args[@]}" -eq 0 ]; then
    echo "platform-images: merge requires at least one tag" >&2
    exit 2
  fi

  docker buildx imagetools create "${tag_args[@]}" \
    --metadata-file "$directory/environment-metadata.json" \
    "${repository}@${amd64_digest}" "${repository}@${arm64_digest}"
  digest="$(jq -er '.["containerimage.digest"] // .["containerimage.descriptor"].digest' "$directory/environment-metadata.json")"

  if ! (set -euo pipefail; write_artifacts "$repository" "$directory" "$digest"); then
    rm -f "$directory/environment" "$directory/environment-artifacts.json"
    return 1
  fi
  echo "${repository}@${digest}" >"$directory/environment"
}

case "${1:-}" in
  archive) [ "$#" = 2 ] || usage; archive "$2" ;;
  publish) [ "$#" -ge 3 ] || usage; shift; publish "$@" ;;
  content-hash) [ "$#" = 1 ] || usage; content_hash ;;
  reuse-if-present) [ "$#" = 4 ] || usage; shift; reuse_if_present "$@" ;;
  publish-arch) [ "$#" -ge 4 ] || usage; shift; publish_arch "$@" ;;
  merge) [ "$#" -ge 6 ] || usage; shift; merge "$@" ;;
  *) usage ;;
esac
