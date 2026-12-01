#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PINNED_DSH_REF="$(node -p "require('$PROJECT_ROOT/package.json').config.upstreamRef")"

apply_patch() {
  local repo_dir="$1"
  local patch_file="$2"
  local expected_hint="$3"

  if [ ! -d "$repo_dir/.git" ] && [ ! -f "$repo_dir/.git" ]; then
    echo "Upstream repo not found at $repo_dir ($expected_hint)." >&2
    echo "Run: git submodule update --init $repo_dir" >&2
    exit 1
  fi

  if git -C "$repo_dir" apply --reverse --check "$patch_file" 2>/dev/null; then
    echo "Upstream patch already applied in $repo_dir."
    return 0
  fi

  git -C "$repo_dir" apply --check "$patch_file"
  git -C "$repo_dir" apply "$patch_file"
  echo "Applied $patch_file to $repo_dir."
}

apply_patch \
  "${DSH_REPO_ROOT:-$PROJECT_ROOT/vendor/deepseek-harness}" \
  "$PROJECT_ROOT/patches/deepseek-harness.patch" \
  "expected $PINNED_DSH_REF"

apply_patch \
  "${DSH_LO_KIT_ROOT:-$PROJECT_ROOT/vendor/dsh-libreoffice-kit}" \
  "$PROJECT_ROOT/patches/dsh-libreoffice-kit.patch" \
  "expected b19bb73"
