#!/usr/bin/env sh

set -eu

# The checkout is for people and agents reading Effect's source; no CI step or check reads it. A Kitman Step's agent
# and a sandboxed check reach no GitHub, so they install without it.
if [ -n "${CI:-}" ] || [ -n "${KITMAN_STEP_CREDENTIAL:-}" ] || [ -n "${KITMAN_CHECK_SANDBOX:-}" ]; then
  exit 0
fi

repo_dir="${KITMAN_EFFECT_REPO_DIR:-.repos/effect}"
repo_url="https://github.com/Effect-TS/effect"
repo_revision="506eef143bcc1750ce58920aac1e45da7265d103" # effect@4.1.2

git_without_global_rewrites() {
  GIT_CONFIG_GLOBAL=/dev/null git "$@"
}

require_clean_checkout() {
  if [ -n "$(git_without_global_rewrites -C "$repo_dir" status --porcelain --untracked-files=all)" ]; then
    echo "Effect source checkout $repo_dir has local or untracked changes. Preserve or remove them, then rerun bun install." >&2
    exit 1
  fi
}

if [ -d "$repo_dir/.git" ]; then
  current_url="$(git_without_global_rewrites -C "$repo_dir" remote get-url origin)"
  case "$current_url" in
    "$repo_url"|*Effect-TS/effect|*Effect-TS/effect.git|*Effect-TS/effect-smol) ;;
    *)
    echo "Expected $repo_dir origin to be the Effect source repository, got $current_url" >&2
    exit 1
    ;;
  esac
  require_clean_checkout
  git_without_global_rewrites -C "$repo_dir" remote set-url origin "$repo_url"
else
  mkdir -p "$(dirname "$repo_dir")"
  if ! git_without_global_rewrites clone --filter=blob:none --no-checkout "$repo_url" "$repo_dir"; then
    # Nothing builds or checks from this checkout, so an unreachable GitHub must not fail the install.
    rm -rf "$repo_dir"
    echo "Could not clone $repo_url; skipping the Effect source checkout. Rerun bun install with network access to add it." >&2
    exit 0
  fi
fi

if ! git_without_global_rewrites -C "$repo_dir" cat-file -e "$repo_revision^{commit}" 2>/dev/null; then
  if ! git_without_global_rewrites -C "$repo_dir" fetch --filter=blob:none origin "$repo_revision"; then
    echo "Could not fetch pinned Effect revision $repo_revision. Check network access, then rerun bun install." >&2
    exit 1
  fi
fi

git_without_global_rewrites -C "$repo_dir" checkout --detach "$repo_revision"
require_clean_checkout
actual_revision="$(git_without_global_rewrites -C "$repo_dir" rev-parse HEAD)"
if [ "$actual_revision" != "$repo_revision" ]; then
  echo "Expected Effect revision $repo_revision, got $actual_revision" >&2
  exit 1
fi
