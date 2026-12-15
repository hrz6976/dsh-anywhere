/**
 * Cloudflare Worker entrypoint for dsh-browser.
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

const DEFAULT_ALLOWED_ORIGINS = pkg.config.allowedOrigins ?? []
const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/
const OAUTH_CALLBACK_CHANNEL = 'dsh-browser-oauth-callback'

// Keep the loopback server and callback aligned with the static assets' _headers.
export const ISOLATION_HEADERS = {
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'require-corp',
}

function resolveAllowedOrigins(env) {
  const raw = env?.ALLOWED_ORIGINS
  if (typeof raw === 'string' && raw.trim() !== '') {
    return raw.split(',').map(s => s.trim()).filter(Boolean)
  }
  return DEFAULT_ALLOWED_ORIGINS
}

function buildUsage(allowedOrigins) {
  return `dsh-browser relay

Same-origin Wisp v1 gateway for DeepSeek Harness Browser PWA${allowedOrigins[0] ? ` (${allowedOrigins[0]}/)` : ''}.

  /_relay/wisp/                -> Wisp v1 TCP-only WebSocket proxy (end-to-end TLS)
`
}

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

function isAllowedCrossOrigin(origin, allowedOrigins = DEFAULT_ALLOWED_ORIGINS) {
  return allowedOrigins.includes(origin) || LOCAL_ORIGIN.test(origin)
}

/**
 * Admit same-origin browser calls (including requests where browsers omit `Origin` and send
 * `Sec-Fetch-Site: same-origin` or `Referer`) plus explicitly allowed cross-origin callers.
 */
function resolveAccess(request, url, allowedOrigins = DEFAULT_ALLOWED_ORIGINS) {
  const origin = request.headers.get('origin')
  if (origin !== null && origin !== '') {
    return { allowed: origin === url.origin || isAllowedCrossOrigin(origin, allowedOrigins) }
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
export async function handleRelay(request, url = new URL(request.url), prefix = '/_relay', allowedOrigins = DEFAULT_ALLOWED_ORIGINS) {
  const subpath = url.pathname.slice(prefix.length) || '/'
  if (subpath === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
    return text(buildUsage(allowedOrigins), 200)
  }
  if (subpath === '/wisp' || subpath === '/wisp/') {
    const { allowed } = resolveAccess(request, url, allowedOrigins)
    if (!allowed) return text('origin not allowed', 403)
    return text('Upgrade Required: Wisp WebSocket endpoint', 426)
  }
  return text('not found', 404)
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
    const allowedOrigins = resolveAllowedOrigins(env)

    if (url.pathname === '/_relay/wisp' || url.pathname === '/_relay/wisp/') {
      if (env?.WISP_DISABLED === '1') return text('Wisp proxy disabled', 503)
      const { allowed } = resolveAccess(request, url, allowedOrigins)
      if (!allowed) return text('origin not allowed', 403)
      if ((request.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
        return text('Upgrade Required: Wisp WebSocket endpoint', 426)
      }
      if (!env?.WISP) return text('Wisp container not configured', 503)
      const stub = env.WISP.get(env.WISP.idFromName('wisp'))
      return await stub.fetch(request)
    }

    if (url.pathname === '/_relay' || url.pathname.startsWith('/_relay/')) {
      return await handleRelay(request, url, '/_relay', allowedOrigins)
    }

    if (url.pathname === '/oauth/callback' && LOCAL_ORIGIN.test(url.origin)) {
      return new Response(CALLBACK_PAGE, {
        status: 200,
        headers: { ...ISOLATION_HEADERS, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      })
    }

    return await env.ASSETS.fetch(request)
  },
}
