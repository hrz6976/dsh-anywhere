/**
 * Cloudflare Worker entrypoint for dsh-browser (https://dsh.1919114.xyz/).
 *
 * Serves the static PWA from `[assets]` (`dist/`) and exposes a single outbound network tunnel:
 *
 *   GET  /_relay/                health / usage text
 *   WS   /_relay/wisp/           Wisp v1 TCP-only WebSocket proxy (Cloudflare Container)
 *
 * All cross-origin browser `fetch` calls that lack CORS (including DeepSeek account sign-in) and
 * all non-CORS guest Linux VM connections tunnel end-to-end TLS over `/_relay/wisp/`, so the Worker
 * never terminates upstream TLS or sees credentials in plaintext.
 */

import pkg from '../../package.json' with { type: 'json' }

const ALLOWED_ORIGINS = pkg.config.allowedOrigins
const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/
const OAUTH_CALLBACK_CHANNEL = 'dsh-browser-oauth-callback'

const USAGE = `dsh-browser relay

Same-origin Wisp v1 gateway for DeepSeek Harness Browser PWA${ALLOWED_ORIGINS[0] ? ` (${ALLOWED_ORIGINS[0]}/)` : ''}.

  /_relay/wisp/                -> Wisp v1 TCP-only WebSocket proxy (end-to-end TLS)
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
 * Admit same-origin browser calls (including requests where browsers omit `Origin` and send
 * `Sec-Fetch-Site: same-origin` or `Referer`) plus explicitly allowed cross-origin callers.
 */
function resolveAccess(request, url) {
  const origin = request.headers.get('origin')
  if (origin !== null && origin !== '') {
    return { allowed: origin === url.origin || isAllowedCrossOrigin(origin) }
  }
  const secFetchSite = request.headers.get('sec-fetch-site')
  const referer = request.headers.get('referer') ?? ''
  return { allowed: secFetchSite === 'same-origin' || referer.startsWith(`${url.origin}/`) }
}

function text(body, status, extra = {}) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extra },
  })
}

/** Handle non-upgraded `/_relay/*` HTTP requests (shared by Cloudflare Workers and local `scripts/serve.mjs`). */
export async function handleRelay(request, url = new URL(request.url), prefix = '/_relay') {
  const subpath = url.pathname.slice(prefix.length) || '/'
  if (subpath === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
    return text(USAGE, 200)
  }
  if (subpath === '/wisp' || subpath === '/wisp/') {
    const { allowed } = resolveAccess(request, url)
    if (!allowed) return text('origin not allowed', 403)
    return text('Upgrade Required: Wisp WebSocket endpoint', 426)
  }
  return text('not found', 404)
}

function distroContentType(key) {
  if (key.endsWith('.wasm')) return 'application/wasm'
  if (key.endsWith('.js') || key.endsWith('.mjs') || key.endsWith('.cjs')) return 'text/javascript; charset=utf-8'
  if (key.endsWith('.json')) return 'application/json; charset=utf-8'
  if (key.endsWith('.tar.gz')) return 'application/gzip'
  return 'application/octet-stream'
}

async function serveR2Distro(request, url, bucket) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return text('method not allowed', 405, { allow: 'GET, HEAD' })
  }
  const key = url.pathname.replace(/^\/+/, '')
  if (key.includes('..')) {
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

    if ((/^\/[a-z-]+\.[a-f0-9]{16}\.(?:erofs|tar\.gz|wasm|js|cjs|json|data|metadata)$/.test(url.pathname) || url.pathname.startsWith('/lazy/')) && env?.DISTROS) {
      return await serveR2Distro(request, url, env.DISTROS)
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
