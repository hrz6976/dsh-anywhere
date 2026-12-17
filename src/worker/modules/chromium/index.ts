export const chromiumCommands = ['chromium-headless-shell', 'puppeteer', 'playwright', 'playwright-cli']

// Keep the kwbox Edge.js entry point in /usr/bin. A browser preload needs a
// Linux parent to start Chromium in the caller's namespaces and pass CDP over pipes.
export function chromiumGuestInit() {
  return `cat > /run/dsh-tools/node <<'NODE'
#!/bin/sh
# Explicit browser preloads opt into a CDP pipe. Plain node still goes to Edge.js.
if [ "$1" = --import ] && { [ "$2" = playwright ] || [ "$2" = puppeteer ]; }; then
  shift 2
  [ "$#" -gt 0 ] || { echo "Expected a script or -e expression" >&2; exit 2; }
  /run/kw/bin/dsh-prepare chromium || exit $?
  exec python3 /run/dsh-tools/chromium/launch.py node "$@"
fi
exec /usr/bin/node "$@"
NODE
chmod 755 /run/dsh-tools/node
ln -sfn /run/dsh-tools/node /run/kw/bin/node`
}
