/**
 * Local static + edge-relay server for `dist/` that matches Cloudflare Workers behaviour:
 *
 * - `/_relay/*` — runs the exact `handleRelay` handler from `src/edge/worker.js` locally.
 * - `/oauth/callback` — loopback OAuth redirect target; hands the callback URL to the app tab over
 *   BroadcastChannel, which replays it into the Worker, then closes itself.
 *
 * Env: PORT (4173), HOST (127.0.0.1), BASE_PREFIX ('' by default).
 */
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, normalize, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { CALLBACK_PAGE, handleRelay } from '../src/edge/worker.js'

const DIST_DIR = resolve(fileURLToPath(new URL('../dist', import.meta.url)))
const PORT = Number(process.env.PORT ?? 4173)
const HOST = process.env.HOST ?? '127.0.0.1'
const BASE_PREFIX = (process.env.BASE_PREFIX ?? '').replace(/\/+$/, '')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gz': 'application/gzip',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

async function serveRelay(req, res, url) {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) for (const v of value) headers.append(name, v)
    else headers.set(name, value)
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
  const request = new Request(url.href, {
    method: req.method,
    headers,
    ...(hasBody ? { body: Readable.toWeb(req), duplex: 'half' } : {}),
  })
  const response = await handleRelay(request, url, '/_relay')
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()))
  if (response.body === null) {
    res.end()
    return
  }
  Readable.fromWeb(response.body).pipe(res)
}

const server = createServer(async (req, res) => {
  const hostHeader = req.headers.host ?? `${HOST}:${PORT}`
  const url = new URL(req.url ?? '/', `http://${hostHeader}`)
  let pathname = decodeURIComponent(url.pathname)

  if (pathname === '/_relay' || pathname.startsWith('/_relay/')) {
    try {
      await serveRelay(req, res, url)
    } catch (error) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(error instanceof Error ? error.message : String(error))
    }
    return
  }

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
  if (rel.startsWith('..') || rel === '_headers') {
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
