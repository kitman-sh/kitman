#!/usr/bin/env bash
# Pulls the Postgres that CI and the image smoke test run, and prints the image to run:
#   image="$(scripts/pull-postgres.sh)"
# Docker Hub refuses some pulls from shared CI machines, so each attempt also tries Google's mirror of it. The digest
# makes both the same image.
set -euo pipefail

image=pgvector/pgvector:0.8.7-pg18@sha256:2358fcba361ed2233a5ed81b5fe4ca779ccb304120ce531a3bf51c0ed7e2bc11

for wait in 0 5 15 30; do
  sleep "$wait"

  for registry in docker.io mirror.gcr.io; do
    if docker pull --quiet "$registry/$image" >&2; then
      echo "$registry/$image"
      exit
    fi
  done
done

echo "pull-postgres: neither Docker Hub nor its mirror gave $image" >&2
exit 1
