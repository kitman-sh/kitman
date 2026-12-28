#!/usr/bin/env bash
# Builds the Environment image of a project that names none, docker/environment:
#   scripts/platform-images.sh archive <file.tar>
#     for this machine, as the archive a checkout's Runner and the tests boot.
#   scripts/platform-images.sh publish <repository> <directory> [docker buildx build options]
#     for amd64 and arm64, pushed by digest, with no tag. It writes `environment`, the image by its digest, and
#     `environment-artifacts.json`, its artifacts for scripts/platform-release.ts, to <directory>. It needs jq and a
#     buildx builder that builds both platforms.
set -euo pipefail

usage() { echo "usage: scripts/platform-images.sh archive <file.tar> | publish <repository> <directory> [options]" >&2; exit 2; }

context="$(cd "$(dirname "$0")/.." && pwd)/docker/environment"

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
  local repository="$1" directory="$2" digest index architecture image attestation
  shift 2
  mkdir -p "$directory"
  rm -f "$directory/environment" "$directory/environment-artifacts.json"

  docker buildx build --platform linux/amd64,linux/arm64 --sbom=true --provenance=mode=max \
    --output "type=image,name=${repository},push-by-digest=true,name-canonical=true,push=true" \
    --metadata-file "$directory/environment-metadata.json" "$@" "$context"
  digest="$(jq -er '.["containerimage.digest"]' "$directory/environment-metadata.json")"

  manifest() { docker buildx imagetools inspect --raw "${repository}@$1"; }
  index="$(manifest "$digest")"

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

  echo "${repository}@${digest}" >"$directory/environment"
}

case "${1:-}" in
  archive) [ "$#" = 2 ] || usage; archive "$2" ;;
  publish) [ "$#" -ge 3 ] || usage; shift; publish "$@" ;;
  *) usage ;;
esac
