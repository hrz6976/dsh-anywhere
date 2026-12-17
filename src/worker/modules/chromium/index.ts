import { preProcessFile } from 'typescript'

export const chromiumCommands = ['chromium-headless-shell', 'puppeteer', 'playwright', 'playwright-cli']

// Scan literal imports before starting the program. Edge.js needs the CDP
// pipes at launch, and retrying a partially executed script can repeat writes.
export function importsBrowser(source: string): boolean {
  return preProcessFile(source, true, true).importedFiles.some(({ fileName }) =>
    ['playwright', 'playwright-core', 'puppeteer', 'puppeteer-core'].includes(fileName))
}

// Keep the kwbox Edge.js entry point in /usr/bin. Only browser scripts need
// a Linux parent to launch Chromium inside the caller's namespaces.
export function chromiumGuestInit() {
  return `mkdir -p /run/dsh-tools/site/playwright
cat > /run/dsh-tools/site/playwright/__init__.py <<'PY'
import subprocess
import sys

subprocess.run(['/run/kw/bin/dsh-prepare', 'chromium'], check=True)
sys.path.insert(0, '/run/dsh-tools/chromium/py')
__path__ = ['/run/dsh-tools/chromium/py/playwright']
__file__ = __path__[0] + '/__init__.py'
PY
cat > /usr/bin/chromium <<'CHROME'
#!/bin/sh
exec /usr/bin/chromium-headless-shell "$@"
CHROME
cat > /run/dsh-tools/node <<'NODE'
#!/bin/sh
# Status 3 means run ordinary Node. Propagate installation failures unchanged.
prepare_browser() {
  case "$1" in
    --import|--require|-r)
      case "$2" in
        playwright|playwright-core|puppeteer|puppeteer-core) /run/kw/bin/dsh-prepare chromium ;;
        *) return 3 ;;
      esac ;;
    --input-type=*|--no-warnings|--enable-source-maps|--) shift; prepare_browser "$@" ;;
    -e|--eval|-p|--print)
      case "$2" in
        *playwright*|*puppeteer*) printf %s "$2" | /run/kw/bin/dsh-prepare chromium --if-imported ;;
        *) return 3 ;;
      esac ;;
    -*) return 3 ;;
    *)
      [ -f "$1" ] && grep -qE 'playwright|puppeteer' -- "$1" || return 3
      /run/kw/bin/dsh-prepare chromium --if-imported < "$1" ;;
  esac
}
if [ "$1" = - ] || { [ "$#" = 0 ] && ! [ -t 0 ]; } ||
   { [ "$1" = --input-type=module ] && { [ "$#" = 1 ] || [ "$2" = - ]; }; }; then
  input=$(mktemp /dev/shm/node.XXXXXX) || exit 1
  trap 'rm -f "$input"' EXIT
  cat > "$input" || exit 1
  prepare_browser "$input"
  status=$?
  exec 0< "$input"
  rm -f "$input"
  [ "$#" -gt 0 ] || set -- -
else
  prepare_browser "$@"
  status=$?
fi
case "$status" in
  0) exec python3 /run/dsh-tools/chromium/launch.py node "$@" ;;
  3) exec /usr/bin/node "$@" ;;
  *) exit "$status" ;;
esac
NODE
chmod 755 /run/dsh-tools/node /usr/bin/chromium
ln -sfn /run/dsh-tools/node /run/kw/bin/node`
}
