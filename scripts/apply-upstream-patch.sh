#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

format_ref() {
  local repo_dir="$1"
  local rel_path="$2"
  local actual_sha pinned_sha
  actual_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  pinned_sha="$(git -C "$PROJECT_ROOT" rev-parse "HEAD:$rel_path" 2>/dev/null || true)"
  if [ -n "$pinned_sha" ] && [ "$actual_sha" != "$pinned_sha" ]; then
    echo "${actual_sha:0:9}, pinned ${pinned_sha:0:9}"
  else
    echo "${actual_sha:0:9}"
  fi
}

save_patches() {
  local rel_path name repo_dir patch_file tmp_patch
  while IFS= read -r rel_path; do
    [ -n "$rel_path" ] || continue
    name="${rel_path#vendor/}"
    repo_dir="$PROJECT_ROOT/$rel_path"
    [ -e "$repo_dir/.git" ] || continue

    patch_file="$PROJECT_ROOT/patches/$name.patch"
    tmp_patch="$(mktemp)"
    git -C "$repo_dir" add -N .
    git -C "$repo_dir" diff HEAD > "$tmp_patch" || {
      git -C "$repo_dir" reset --quiet
      rm -f "$tmp_patch"
      exit 1
    }
    git -C "$repo_dir" reset --quiet

    if [ -s "$tmp_patch" ]; then
      mkdir -p "$PROJECT_ROOT/patches"
      mv "$tmp_patch" "$patch_file"
      echo "Saved patches/$name.patch from $rel_path ($(format_ref "$repo_dir" "$rel_path"))."
    else
      rm -f "$tmp_patch"
      if [ -f "$patch_file" ]; then
        rm -f "$patch_file"
        echo "Removed empty patches/$name.patch ($rel_path is clean)."
      fi
    fi
  done < <(git -C "$PROJECT_ROOT" config -f .gitmodules --get-regexp '^submodule\..*\.path$' | awk '$2 ~ /^vendor\// { print $2 }')
}

apply_patches() {
  shopt -s nullglob
  local patch_file name rel_path repo_dir pinned_sha ref_info
  for patch_file in "$PROJECT_ROOT"/patches/*.patch; do
    name="$(basename "$patch_file" .patch)"
    rel_path="vendor/$name"
    repo_dir="$PROJECT_ROOT/$rel_path"

    if [ ! -e "$repo_dir/.git" ]; then
      pinned_sha="$(git -C "$PROJECT_ROOT" rev-parse --short "HEAD:$rel_path" 2>/dev/null || echo "uncommitted")"
      echo "Upstream submodule not initialized at $rel_path (pinned at $pinned_sha)." >&2
      echo "Run: git submodule update --init $rel_path" >&2
      exit 1
    fi

    ref_info="$(format_ref "$repo_dir" "$rel_path")"
    if git -C "$repo_dir" apply --reverse --check "$patch_file" 2>/dev/null; then
      echo "Upstream patch already applied in $rel_path ($ref_info)."
      continue
    fi

    git -C "$repo_dir" apply --check "$patch_file"
    git -C "$repo_dir" apply "$patch_file"
    echo "Applied patches/$name.patch to $rel_path ($ref_info)."
  done
}

case "${1:-}" in
  "")
    apply_patches
    ;;
  --save|save)
    save_patches
    ;;
  *)
    echo "Usage: $0 [--save]" >&2
    exit 1
    ;;
esac
