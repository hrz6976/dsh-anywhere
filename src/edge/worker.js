/**
 * Cloudflare Worker entrypoint for dsh-browser (https://dsh.1919114.xyz/).
 *
 * Serves the static PWA from `[assets]` (`dist/`) and handles same-origin relay routes under
 * `/_relay/*` so DeepSeek account sign-in works with zero CORS overhead:
 *
 *   GET  /_relay/                                      health / usage text
 *   *    /_relay/platform/<path>?<query>            -> https://platform.deepseek.com/<path>?<query>
 *   *    /_relay/harness/<path>?<query>             -> https://harness.deepseek.com/<path>?<query>
 *
 * Also exported as `handleRelay` so local `scripts/serve.mjs` runs the exact same relay logic.
 * The relay sees credentials in transit (`authorization`, `x-dsh-auth-token`) and never logs or
 * stores them.
 */

import pkg from '../../package.json' with { type: 'json' }

const DEEPSEEK_TARGETS = {
  platform: 'https://platform.deepseek.com',
  harness: 'https://harness.deepseek.com',
}

/** Allowlisted stateless HTTP package mirrors for `unkernel` `fetchRoutes` (`GET`/`HEAD` only). */
const PKG_TARGETS = {
  alpine: 'https://dl-cdn.alpinelinux.org',
  npm: 'https://registry.npmjs.org',
  pypi: 'https://pypi.org',
  'pypi-files': 'https://files.pythonhosted.org',
}

const PKG_FORWARD_HEADERS = ['range', 'if-range', 'if-modified-since', 'if-none-match', 'accept']

const ALLOWED_ORIGINS = pkg.config.allowedOrigins
const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/

const ALLOWED_METHODS = 'GET, HEAD, POST, PUT, DELETE, PATCH, OPTIONS'
const RELAY_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH'])
const OAUTH_CALLBACK_CHANNEL = 'dsh-browser-oauth-callback'

const DROP_REQUEST_HEADERS = new Set([
  'host',
  'origin',
  'referer',
  'cookie',
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'x-real-ip',
  'true-client-ip',
])
const DROP_REQUEST_PREFIXES = ['cf-', 'x-forwarded-', 'sec-fetch-']

const DROP_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'set-cookie2',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'strict-transport-security',
  'content-security-policy',
  'content-security-policy-report-only',
  'alt-svc',
  'report-to',
  'nel',
])

const BASE_EXPOSE_HEADERS = ['content-type', 'content-length', 'etag', 'x-ds-trace-id', 'www-authenticate', 'location', 'x-request-id']

const USAGE = `dsh-browser relay

Same-origin relay for DeepSeek Harness Browser PWA${ALLOWED_ORIGINS[0] ? ` (${ALLOWED_ORIGINS[0]}/)` : ''}.

  /_relay/platform/<path>      -> https://platform.deepseek.com/<path>
  /_relay/harness/<path>       -> https://harness.deepseek.com/<path>
  /_relay/pkg/<repo>/<path>    -> allowlisted package mirror (alpine, npm, pypi, pypi-files)
  /_relay/wisp/                -> Wisp v1 TCP-only WebSocket proxy (Cloudflare Container)
  /_relay/fetch?url=<url>      -> <url> (CORS-free HTTP proxy)
`

export const CALLBACK_PAGE = `<!doctype html><meta charset="utf-8"><title>DeepSeek sign-in</title>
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

function isAllowedCrossOrigin(origin) {
  return ALLOWED_ORIGINS.includes(origin) || LOCAL_ORIGIN.test(origin)
}

/**
 * Admit same-origin browser calls (including GET requests where browsers omit `Origin` and send
 * `Sec-Fetch-Site: same-origin` or `Referer`) plus explicitly allowed cross-origin callers.
 */
function resolveAccess(request, url) {
  const origin = request.headers.get('origin')
  if (origin !== null && origin !== '') {
    if (origin === url.origin || isAllowedCrossOrigin(origin)) {
      return { allowed: true, corsOrigin: origin === url.origin ? null : origin }
    }
    return { allowed: false, corsOrigin: null }
  }
  const secFetchSite = request.headers.get('sec-fetch-site')
  const referer = request.headers.get('referer') ?? ''
  if (secFetchSite === 'same-origin' || referer.startsWith(`${url.origin}/`)) {
    return { allowed: true, corsOrigin: null }
  }
  return { allowed: false, corsOrigin: null }
}

function corsHeaders(origin) {
  if (origin === null) return {}
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': ALLOWED_METHODS,
    'access-control-max-age': '600',
    vary: 'origin',
  }
}

function text(body, status, extra = {}) {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extra } })
}

function preflight(request, origin) {
  const headers = corsHeaders(origin)
  const requested = request.headers.get('access-control-request-headers')
  if (requested) headers['access-control-allow-headers'] = requested
  headers.vary = 'origin, access-control-request-headers, access-control-request-method'
  return new Response(null, { status: 204, headers })
}

function relayResponse(upstream, corsOrigin, { dropEncoding = false, finalUrl = null } = {}) {
  const headers = new Headers()
  const expose = new Set(BASE_EXPOSE_HEADERS)
  for (const [name, value] of upstream.headers) {
    const lower = name.toLowerCase()
    if (DROP_RESPONSE_HEADERS.has(lower) || lower.startsWith('access-control-')) continue
    if (dropEncoding && (lower === 'content-encoding' || lower === 'content-length')) continue
    headers.append(name, value)
    expose.add(lower)
  }
  if (finalUrl) {
    headers.set('x-dsh-final-url', finalUrl)
    expose.add('x-dsh-final-url')
  }
  headers.set('cache-control', 'no-store')
  if (corsOrigin !== null) {
    for (const [name, value] of Object.entries(corsHeaders(corsOrigin))) headers.set(name, value)
    headers.set('access-control-expose-headers', [...expose].join(', '))
  }
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers })
}

function hasBody(method) {
  return method !== 'GET' && method !== 'HEAD'
}

async function relayDeepSeek(request, url, target, rest, corsOrigin) {
  const headers = new Headers()
  for (const [name, value] of request.headers) {
    const lower = name.toLowerCase()
    if (DROP_REQUEST_HEADERS.has(lower)) continue
    if (DROP_REQUEST_PREFIXES.some((p) => lower.startsWith(p))) continue
    headers.append(name, value)
  }
  const init = {
    method: request.method,
    headers,
    body: hasBody(request.method) ? request.body : undefined,
    redirect: 'manual',
  }
  // Node's undici fetch requires `duplex: 'half'` when streaming a Request body.
  if (init.body !== undefined) init.duplex = 'half'
  const upstream = await fetch(`${target}${rest}${url.search}`, init)
  return relayResponse(upstream, corsOrigin)
}

async function relayPkg(request, url, subpath, corsOrigin) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return text('pkg relay only supports GET and HEAD', 405, { ...corsHeaders(corsOrigin), allow: 'GET, HEAD, OPTIONS' })
  }
  const match = /^\/pkg\/([a-z0-9-]+)(\/.*)$/.exec(subpath)
  if (match === null) return text('not found', 404, corsHeaders(corsOrigin))
  const target = PKG_TARGETS[match[1]]
  if (target === undefined) return text(`unknown pkg repo: ${match[1]}`, 403, corsHeaders(corsOrigin))
  const rest = match[2]
  if (rest.includes('/../') || rest.includes('/./')) return text('bad path', 400, corsHeaders(corsOrigin))

  const headers = new Headers()
  for (const name of PKG_FORWARD_HEADERS) {
    const value = request.headers.get(name)
    if (value !== null) headers.set(name, value)
  }
  const upstream = await fetch(`${target}${rest}${url.search}`, {
    method: request.method,
    headers,
    redirect: 'follow',
  })
  return relayResponse(upstream, corsOrigin)
}

async function relayFetch(request, url, corsOrigin) {
  const raw = url.searchParams.get('url')
  if (!raw) return text('missing url parameter', 400, corsHeaders(corsOrigin))
  let target
  try {
    target = new URL(raw)
  } catch {
    return text('invalid url parameter', 400, corsHeaders(corsOrigin))
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return text('only http and https URLs are supported', 400, corsHeaders(corsOrigin))
  }
  const headers = new Headers()
  for (const [name, value] of request.headers) {
    const lower = name.toLowerCase()
    if (DROP_REQUEST_HEADERS.has(lower) || lower === 'accept-encoding') continue
    if (DROP_REQUEST_PREFIXES.some((p) => lower.startsWith(p))) continue
    headers.append(name, value)
  }
  const init = {
    method: request.method,
    headers,
    body: hasBody(request.method) ? request.body : undefined,
    redirect: url.searchParams.get('redirect') === 'manual' ? 'manual' : 'follow',
  }
  if (init.body !== undefined) init.duplex = 'half'
  const upstream = await fetch(target.href, init)
  return relayResponse(upstream, corsOrigin, { dropEncoding: true, finalUrl: upstream.url || target.href })
}

/** Handle `/_relay/*` requests (shared by Cloudflare Workers and local `scripts/serve.mjs`). */
export async function handleRelay(request, url = new URL(request.url), prefix = '/_relay') {
  const subpath = url.pathname.slice(prefix.length) || '/'

  if (subpath === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
    return text(USAGE, 200)
  }

  const { allowed, corsOrigin } = resolveAccess(request, url)
  if (!allowed) return text('origin not allowed', 403)

  if (request.method === 'OPTIONS') return preflight(request, corsOrigin ?? url.origin)
  if (!RELAY_METHODS.has(request.method)) {
    return text('method not allowed', 405, { ...corsHeaders(corsOrigin), allow: ALLOWED_METHODS })
  }

  try {
    if (subpath === '/fetch') return await relayFetch(request, url, corsOrigin)
    if (subpath.startsWith('/pkg/')) return await relayPkg(request, url, subpath, corsOrigin)

    const match = /^\/(platform|harness)(\/.*)$/.exec(subpath)
    if (match !== null) return await relayDeepSeek(request, url, DEEPSEEK_TARGETS[match[1]], match[2], corsOrigin)
  } catch (error) {
    return text(`upstream fetch failed: ${error instanceof Error ? error.message : String(error)}`, 502, corsHeaders(corsOrigin))
  }

  return text('not found', 404, corsHeaders(corsOrigin))
}

function distroContentType(key) {
  if (key.endsWith('.wasm')) return 'application/wasm'
  if (key.endsWith('.js') || key.endsWith('.mjs') || key.endsWith('.cjs')) return 'text/javascript; charset=utf-8'
  if (key.endsWith('.json')) return 'application/json; charset=utf-8'
  if (key.endsWith('.ttf')) return 'font/ttf'
  if (key.endsWith('.otf')) return 'font/otf'
  return 'application/octet-stream'
}

async function serveR2Distro(request, url, bucket) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return text('method not allowed', 405, { allow: 'GET, HEAD' })
  }
  const key = url.pathname.replace(/^\/+/, '')
  if (key.includes('..') || !key.startsWith('distros/')) {
    return text('bad path', 400)
  }
  const hasRange = request.headers.has('range')
  const obj = request.method === 'HEAD'
    ? await bucket.head(key)
    : await bucket.get(key, hasRange ? { range: request.headers } : undefined)
  if (obj === null) return text('not found', 404)

  const headers = new Headers()
  headers.set('content-type', distroContentType(key))
  headers.set('accept-ranges', 'bytes')
  headers.set('cache-control', 'public, max-age=31536000, immutable')
  if (obj.httpEtag) headers.set('etag', obj.httpEtag)

  if (request.method === 'HEAD') {
    headers.set('content-length', String(obj.size))
    return new Response(null, { status: 200, headers })
  }

  if (hasRange && obj.range && typeof obj.range.offset === 'number' && typeof obj.range.length === 'number') {
    const start = obj.range.offset
    const end = start + obj.range.length - 1
    headers.set('content-range', `bytes ${String(start)}-${String(end)}/${String(obj.size)}`)
    headers.set('content-length', String(obj.range.length))
    return new Response(obj.body, { status: 206, headers })
  }

  headers.set('content-length', String(obj.size))
  return new Response(obj.body, { status: 200, headers })
}

/**
 * Single named Cloudflare Container Durable Object hosting `@mercuryworkshop/wisp-js/server`
 * (`container/wisp/Dockerfile`). Uses plain ES class DO interface so `src/edge/worker.js`
 * stays importable in Node (`scripts/serve.mjs`) without `cloudflare:workers`.
 */
export class WispContainer {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
    this.sleepAfter = '10m'
  }

  async fetch(request) {
    const container = this.ctx.container
    if (!container) return text('Wisp container binding unavailable', 503)
    if (!container.running) {
      container.start({ enableInternet: true })
    }
    const port = container.getTcpPort(8080)
    const containerUrl = new URL(request.url)
    containerUrl.protocol = 'http:'
    containerUrl.hostname = 'container'
    // Wait briefly for the Node Wisp server to accept TCP on port 8080 on cold start.
    let lastError
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        return await port.fetch(new Request(containerUrl.href, request))
      } catch (err) {
        lastError = err
        await new Promise(resolve => setTimeout(resolve, 250))
      }
    }
    return text(`Wisp container start failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`, 503)
  }
}

async function serveStaticAssetWithRange(request, env) {
  const rangeHeader = request.headers.get('range')
  if (!rangeHeader || (request.method !== 'GET' && request.method !== 'HEAD')) {
    const res = await env.ASSETS.fetch(request)
    if (!res.ok) return res
    const headers = new Headers(res.headers)
    headers.set('accept-ranges', 'bytes')
    headers.set('cache-control', 'public, max-age=31536000, immutable')
    return new Response(res.body, { status: res.status, headers })
  }

  // Workers Static Assets returns 200 (whole file) on Range requests; slice 206 for HttpBase's header probe.
  const fullRes = await env.ASSETS.fetch(new Request(request.url, { method: 'GET' }))
  if (!fullRes.ok) return fullRes
  const bytes = new Uint8Array(await fullRes.arrayBuffer())
  const total = bytes.byteLength
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
  if (!match || (match[1] === '' && match[2] === '')) {
    return new Response(null, { status: 416, headers: { 'content-range': `bytes */${String(total)}` } })
  }
  const start = match[1] === '' ? Math.max(0, total - Number(match[2])) : Number(match[1])
  const end = match[1] === '' || match[2] === '' ? total - 1 : Math.min(total - 1, Number(match[2]))
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
    return new Response(null, { status: 416, headers: { 'content-range': `bytes */${String(total)}` } })
  }
  const slice = bytes.subarray(start, end + 1)
  const headers = new Headers()
  headers.set('content-type', 'application/octet-stream')
  headers.set('accept-ranges', 'bytes')
  headers.set('cache-control', 'public, max-age=31536000, immutable')
  headers.set('content-range', `bytes ${String(start)}-${String(end)}/${String(total)}`)
  headers.set('content-length', String(slice.byteLength))
  const etag = fullRes.headers.get('etag')
  if (etag) headers.set('etag', etag)
  return new Response(request.method === 'HEAD' ? null : slice, { status: 206, headers })
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    if (url.pathname === '/_relay/wisp' || url.pathname === '/_relay/wisp/') {
      if (env?.WISP_DISABLED === '1') return text('Wisp proxy disabled', 503)
      const { allowed } = resolveAccess(request, url)
      if (!allowed) return text('origin not allowed', 403)
      if ((request.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
        return text('Upgrade Required: Wisp WebSocket endpoint', 426)
      }
      if (!env?.WISP) return text('Wisp container not configured', 503)
      const stub = env.WISP.get(env.WISP.idFromName('wisp'))
      return await stub.fetch(request)
    }

    if (url.pathname === '/_relay' || url.pathname.startsWith('/_relay/')) {
      return await handleRelay(request, url, '/_relay')
    }

    if (url.pathname.startsWith('/distros/') && env?.DISTROS) {
      return await serveR2Distro(request, url, env.DISTROS)
    }

    if (url.pathname.startsWith('/vm/') && url.pathname.endsWith('.erofs') && env?.ASSETS) {
      return await serveStaticAssetWithRange(request, env)
    }

    if (url.pathname === '/oauth/callback' && LOCAL_ORIGIN.test(url.origin)) {
      return new Response(CALLBACK_PAGE, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      })
    }

    return await env.ASSETS.fetch(request)
  },
}
