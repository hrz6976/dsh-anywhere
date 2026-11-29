/**
 * Cloudflare Worker entrypoint for dsh-browser (https://dsh.1919114.xyz/).
 *
 * Serves the static PWA from `[assets]` (`dist/`) and handles same-origin relay routes under
 * `/_relay/*` so DeepSeek account sign-in and git smart-HTTP work with zero CORS overhead:
 *
 *   GET  /_relay/                                      health / usage text
 *   *    /_relay/platform/<path>?<query>            -> https://platform.deepseek.com/<path>?<query>
 *   *    /_relay/harness/<path>?<query>             -> https://harness.deepseek.com/<path>?<query>
 *   GET  /_relay/git/<host>/<repo>/info/refs?...    -> https://<host>/<repo>/info/refs?...
 *   POST /_relay/git/<host>/<repo>/git-upload-pack
 *   POST /_relay/git/<host>/<repo>/git-receive-pack -> https://<host>/<repo>/...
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

const GIT_HOSTS = pkg.config.gitHosts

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

const GIT_REQUEST_HEADERS = ['authorization', 'content-type', 'accept', 'git-protocol', 'user-agent', 'accept-encoding']
const DEFAULT_GIT_UA = 'git/isomorphic-git'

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

  /_relay/platform/<path>  -> https://platform.deepseek.com/<path>
  /_relay/harness/<path>   -> https://harness.deepseek.com/<path>
  /_relay/fetch?url=<url>  -> <url>  (CORS-free HTTP proxy for shell curl)
  /_relay/git/<host>/<repo>/(info/refs|git-upload-pack|git-receive-pack)
                           -> https://<host>/<repo>/...  (git smart HTTP only)
     git hosts: ${GIT_HOSTS.join(', ')}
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

function isGitSmartHttp(request, rest, url) {
  if (request.method === 'GET' && rest.endsWith('/info/refs')) {
    const service = url.searchParams.get('service')
    return service === 'git-upload-pack' || service === 'git-receive-pack'
  }
  if (request.method === 'POST') {
    return rest.endsWith('/git-upload-pack') || rest.endsWith('/git-receive-pack')
  }
  return false
}

async function relayGit(request, url, subpath, corsOrigin) {
  const match = /^\/git\/([^/]+)(\/.+)$/.exec(subpath)
  if (match === null) return text('not found', 404, corsHeaders(corsOrigin))
  const host = match[1].toLowerCase()
  const rest = match[2]
  if (!GIT_HOSTS.includes(host)) return text(`git host not allowed: ${host}`, 403, corsHeaders(corsOrigin))
  if (rest.includes('/../') || rest.includes('/./')) return text('bad path', 400, corsHeaders(corsOrigin))
  if (!isGitSmartHttp(request, rest, url)) {
    return text('only git smart-HTTP requests are relayed', 403, corsHeaders(corsOrigin))
  }

  const headers = new Headers()
  for (const name of GIT_REQUEST_HEADERS) {
    const value = request.headers.get(name)
    if (value !== null) headers.set(name, value)
  }
  if (!headers.has('user-agent') || !/^git\//i.test(headers.get('user-agent'))) {
    headers.set('user-agent', DEFAULT_GIT_UA)
  }

  const init = {
    method: request.method,
    headers,
    body: request.method === 'POST' ? request.body : undefined,
    redirect: request.method === 'GET' ? 'follow' : 'manual',
  }
  if (init.body !== undefined) init.duplex = 'half'
  const upstream = await fetch(`https://${host}${rest}${url.search}`, init)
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
    if (subpath.startsWith('/git/')) return await relayGit(request, url, subpath, corsOrigin)

    const match = /^\/(platform|harness)(\/.*)$/.exec(subpath)
    if (match !== null) return await relayDeepSeek(request, url, DEEPSEEK_TARGETS[match[1]], match[2], corsOrigin)
  } catch (error) {
    return text(`upstream fetch failed: ${error instanceof Error ? error.message : String(error)}`, 502, corsHeaders(corsOrigin))
  }

  return text('not found', 404, corsHeaders(corsOrigin))
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    if (url.pathname === '/_relay' || url.pathname.startsWith('/_relay/')) {
      return await handleRelay(request, url, '/_relay')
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
