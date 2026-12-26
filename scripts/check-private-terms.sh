#!/usr/bin/env bash
# Fails when what `<base>..HEAD` adds, its commits, or $TEXT (a branch name, and a pull request's title and body) holds a
# private term:
#   PRIVATE_TERMS='<extended regex>' scripts/check-private-terms.sh <base>
# It names the places and never prints a term. Without PRIVATE_TERMS, as in a fork, it checks nothing.
set -euo pipefail

base="${1:?usage: scripts/check-private-terms.sh <base>}"
if [ -z "${PRIVATE_TERMS:-}" ]; then echo "private-terms: PRIVATE_TERMS is not set, so nothing was checked"; exit 0; fi

holds() { grep -qiE -- "$PRIVATE_TERMS"; }
found=0
report() { echo "private-terms: a private term is in $1" >&2; found=1; }

while IFS= read -r -d '' path; do
  if printf '%s' "$path" | holds; then report "the name of a changed file"; fi
  # grep reads all of its input here, so git never writes to a closed pipe. A binary file is read as text too.
  if [ "$(git diff --no-ext-diff --no-textconv --text --unified=0 "$base...HEAD" -- "$path" | grep -a -E '^\+' | grep -a -ciE -- "$PRIVATE_TERMS")" != 0 ]; then
    report "what the change adds to $(printf '%s' "$path" | holds && echo 'that file' || echo "$path")"
  fi
done < <(git diff --name-only -z --diff-filter=d "$base...HEAD")

for commit in $(git rev-list "$base..HEAD"); do
  if [ "$(git show --no-patch --format='%an %ae %cn %ce %B' "$commit" | grep -ciE -- "$PRIVATE_TERMS")" != 0 ]; then
    report "the message or author of commit $commit"
  fi
done
if [ "$(printf '%s' "${TEXT:-}" | grep -ciE -- "$PRIVATE_TERMS")" != 0 ]; then report "the branch name or the pull request's title or body"; fi

[ "$found" = 0 ] && echo "private-terms: none found"
exit "$found"
