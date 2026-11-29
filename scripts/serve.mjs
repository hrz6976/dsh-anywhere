/**
 * Local static server for `dist/` that matches GitHub Pages behaviour, plus one dev-only helper
 * (CORS for account sign-in and git goes through the deployed relay, which accepts loopback origins):
 *
 * - `/oauth/callback` — the loopback OAuth redirect target. It hands the full callback URL to the
 *   app tab over a BroadcastChannel, which replays it into the Worker, then closes itself.
 *
 * Env: PORT (4173), HOST (127.0.0.1), BASE_PREFIX ('' or e.g. /dsh).
 */
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIST_DIR = resolve(fileURLToPath(new URL('../dist', import.meta.url)))
const PORT = Number(process.env.PORT ?? 4173)
const HOST = process.env.HOST ?? '127.0.0.1'
const BASE_PREFIX = (process.env.BASE_PREFIX ?? '').replace(/\/+$/, '')
const OAUTH_CALLBACK_CHANNEL = 'dsh-browser-oauth-callback'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gz': 'application/gzip',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

const CALLBACK_PAGE = `<!doctype html><meta charset="utf-8"><title>DeepSeek sign-in</title>
<body style="font:14px system-ui;padding:24px"><p id="m">Finishing sign-in…</p><script>
const ch = new BroadcastChannel(${JSON.stringify(OAUTH_CALLBACK_CHANNEL)});
const m = document.getElementById('m');
ch.onmessage = (e) => { if (e.data && e.data.ack === location.href) {
  m.textContent = e.data.ok ? 'Signed in. You can close this tab.' : 'Sign-in failed: ' + e.data.error;
  if (e.data.ok) setTimeout(() => window.close(), 600);
} };
ch.postMessage({ href: location.href });
setTimeout(() => { if (m.textContent.startsWith('Finishing')) m.textContent = 'No DeepSeek Harness tab answered. Keep the app tab open and retry sign-in.'; }, 5000);
</script>`

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`)
  let pathname = decodeURIComponent(url.pathname)

  if (pathname === '/oauth/callback') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(CALLBACK_PAGE)
    return
  }
  if (BASE_PREFIX) {
    if (pathname === BASE_PREFIX) {
      res.writeHead(302, { location: `${BASE_PREFIX}/` })
      res.end()
      return
    }
    if (!pathname.startsWith(`${BASE_PREFIX}/`)) {
      res.writeHead(404)
      res.end('Not Found')
      return
    }
    pathname = pathname.slice(BASE_PREFIX.length)
  }
  if (pathname === '/' || pathname === '') pathname = '/index.html'
  const rel = normalize(pathname).replace(/^\/+/, '')
  if (rel.startsWith('..')) {
    res.writeHead(403)
    res.end()
    return
  }
  try {
    const body = await readFile(join(DIST_DIR, rel))
    // Never set Content-Encoding: gzip on .tar.gz — the Worker inflates gzip itself.
    res.writeHead(200, {
      'content-type': MIME[extname(rel)] ?? (rel === 'open-in-app/apps' ? MIME['.json'] : 'application/octet-stream'),
      'cache-control': 'no-cache',
    })
    res.end(body)
  } catch {
    res.writeHead(404)
    res.end(`Not Found: ${rel}`)
  }
})

server.listen(PORT, HOST, () => {
  console.log(`dsh-browser serving ${DIST_DIR} at http://${HOST}:${PORT}${BASE_PREFIX || ''}/`)
})
