#!/usr/bin/env bash
# Reads changed files, one a line, and prints whether CI must build the release images before the change merges:
#   git diff --name-only --no-renames <base> | scripts/affects-images.sh
# The Dockerfiles, the image workflow, the scripts those run and the manifests the images install from do; application
# source alone does not, so most changes never wait for an image build.
set -euo pipefail
cd "$(dirname "$0")/.."

export AFFECTS='^(\.dockerignore|docker/environment/.*|apps/(api|worker|web|site)/Dockerfile|kits/[^/]+/package\.json|\.github/workflows/(images|build-images)\.yml|apps/api/scripts/(build-kits|kit-builds|store-kits)\.ts|scripts/((platform-images|image-smoke|pull-postgres)\.sh|(code-mode-smoke|script)\.ts))$'

# A file a Dockerfile copies by name, such as a package.json or bun.lock, affects them too.
awk '
  FILENAME != "-" {
    if ($1 == "COPY" && $0 !~ / --from=/) for (i = 2; i < NF; i++) copied[$i]
    next
  }
  $0 in copied || $0 ~ ENVIRON["AFFECTS"] { affected = 1 }
  END { print affected ? "true" : "false" }
' apps/{api,worker,web,site}/Dockerfile -
