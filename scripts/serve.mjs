/**
 * Local static + edge-relay server for `dist/` that matches Cloudflare Workers behaviour:
 *
 * - `/_relay/*` — runs the exact `handleRelay` handler from `src/edge/worker.js` locally.
 * - `/oauth/callback` — loopback OAuth redirect target; hands the callback URL to the app tab over
 *   BroadcastChannel, which replays it into the Worker, then closes itself.
 *
 * Env: PORT (4173), HOST (127.0.0.1), BASE_PREFIX ('' by default).
 */
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, normalize, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { CALLBACK_PAGE, ISOLATION_HEADERS, handleRelay } from '../src/edge/worker.js'
import { handleWispUpgrade } from '../src/edge/wisp-server.mjs'

const DIST_DIR = resolve(fileURLToPath(new URL('../dist', import.meta.url)))
const r2Keys = new Set((await readFile(join(DIST_DIR, '.assetsignore'), 'utf8')).trim().split('\n'))
const PORT = Number(process.env.PORT ?? 4173)
const HOST = process.env.HOST ?? '127.0.0.1'
const BASE_PREFIX = (process.env.BASE_PREFIX ?? '').replace(/\/+$/, '')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gz': 'application/gzip',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.erofs': 'application/octet-stream',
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

  for (const [name, value] of Object.entries(ISOLATION_HEADERS)) res.setHeader(name, value)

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
    const filePath = join(DIST_DIR, rel)
    if (rel === 'vm/distro-manifest.json') {
      // The preview server serves the downloaded build's distro files itself.
      const manifest = JSON.parse(await readFile(filePath, 'utf8'))
      delete manifest.distrosBase
      res.writeHead(200, { 'content-type': MIME['.json'], 'cache-control': 'no-cache' })
      res.end(JSON.stringify(manifest))
      return
    }
    const info = await stat(filePath)
    if (!info.isFile()) throw new Error('not a file')
    const contentType = MIME[extname(rel)] ?? (rel === 'open-in-app/apps' ? MIME['.json'] : 'application/octet-stream')
    const etag = `"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`
    const baseHeaders = {
      'content-type': contentType,
      'cache-control': r2Keys.has(rel) ? 'public, max-age=31536000, immutable' : 'no-cache',
      'accept-ranges': 'bytes',
      etag,
    }
    const rangeHeader = req.headers.range
    if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
      if (match === null || (match[1] === '' && match[2] === '')) {
        res.writeHead(416, { 'content-range': `bytes */${String(info.size)}` })
        res.end()
        return
      }
      const start = match[1] === '' ? Math.max(0, info.size - Number(match[2])) : Number(match[1])
      const end = match[1] === '' || match[2] === '' ? info.size - 1 : Math.min(info.size - 1, Number(match[2]))
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= info.size) {
        res.writeHead(416, { 'content-range': `bytes */${String(info.size)}` })
        res.end()
        return
      }
      // Never set Content-Encoding: gzip on .tar.gz — the Worker inflates gzip itself.
      res.writeHead(206, {
        ...baseHeaders,
        'content-range': `bytes ${String(start)}-${String(end)}/${String(info.size)}`,
        'content-length': String(end - start + 1),
      })
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      createReadStream(filePath, { start, end }).pipe(res)
      return
    }
    res.writeHead(200, { ...baseHeaders, 'content-length': String(info.size) })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    createReadStream(filePath).pipe(res)
  } catch {
    res.writeHead(404)
    res.end(`Not Found: ${rel}`)
  }
})

server.on('upgrade', (req, socket, head) => {
  if (handleWispUpgrade(req, socket, head)) return
  socket.destroy()
})

server.listen(PORT, HOST, () => {
  console.log(`dsh-browser serving ${DIST_DIR} at http://${HOST}:${PORT}${BASE_PREFIX || ''}/`)
})
