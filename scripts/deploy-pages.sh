#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${DSH_PAGES_REPO:-https://github.com/hrz6976/dsh.git}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DIST_DIR="$PROJECT_ROOT/dist"

if [ ! -f "$DIST_DIR/index.html" ] || [ ! -f "$DIST_DIR/vfs/vfs-image.tar.gz" ]; then
  echo "dist/ missing — run npm run build first." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

cp -R "$DIST_DIR/." "$TMP_DIR/"
cd "$TMP_DIR"
git init -q -b gh-pages
git config user.name "$(git -C "$PROJECT_ROOT" config user.name || echo 'dsh-browser')"
git config user.email "$(git -C "$PROJECT_ROOT" config user.email || echo 'dsh-browser@users.noreply.github.com')"
git add -A
git commit -q -m "deploy: dsh-browser PWA ($(date -u '+%Y-%m-%dT%H:%M:%SZ'))"
git push --force "$REPO_URL" gh-pages:gh-pages
echo "Deployed dist/ to $REPO_URL (branch gh-pages)"
