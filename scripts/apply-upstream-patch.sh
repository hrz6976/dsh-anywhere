#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PATCH_FILE="$PROJECT_ROOT/patches/deepseek-harness.patch"
DSH_REPO="${DSH_REPO_ROOT:-$PROJECT_ROOT/vendor/deepseek-harness}"
PINNED_REF="$(node -p "require('$PROJECT_ROOT/package.json').config.upstreamRef")"

if [ ! -d "$DSH_REPO/.git" ] && [ ! -f "$DSH_REPO/.git" ]; then
  echo "Upstream repo not found at $DSH_REPO (expected $PINNED_REF)." >&2
  echo "Run: git submodule update --init vendor/deepseek-harness (or set DSH_REPO_ROOT)." >&2
  exit 1
fi

if git -C "$DSH_REPO" apply --reverse --check "$PATCH_FILE" 2>/dev/null; then
  echo "Upstream patch already applied in $DSH_REPO."
  exit 0
fi

git -C "$DSH_REPO" apply --check "$PATCH_FILE"
git -C "$DSH_REPO" apply "$PATCH_FILE"
echo "Applied $PATCH_FILE to $DSH_REPO."
