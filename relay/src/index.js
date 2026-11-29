/**
 * dsh-cors-relay: a small, dependency-free Cloudflare Worker that lets the
 * browser-only DeepSeek Harness PWA (https://hrz6976.github.io/dsh/) reach
 * upstreams that do not send CORS headers.
 *
 * Routes:
 *   GET  /                                   health / usage text
 *   *    /platform/<path>?<query>            -> https://platform.deepseek.com/<path>?<query>
 *   *    /harness/<path>?<query>             -> https://harness.deepseek.com/<path>?<query>
 *   GET  /git/<host>/<repo>/info/refs?service=git-upload-pack|git-receive-pack
 *   POST /git/<host>/<repo>/git-upload-pack
 *   POST /git/<host>/<repo>/git-receive-pack -> https://<host>/<repo>/...
 *
 * The /git prefix follows isomorphic-git's `corsProxy` URL format
 * (`${corsProxy}/${url without scheme}`) and, like @isomorphic-git/cors-proxy,
 * only forwards git smart-HTTP requests to an allowlist of hosts, so it cannot
 * be used as an open proxy.
 *
 * The relay sees credentials in transit (authorization, x-dsh-auth-token).
 * It never logs or stores them.
 */

const DEEPSEEK_TARGETS = {
  platform: 'https://platform.deepseek.com',
  harness: 'https://harness.deepseek.com',
}

const GIT_HOSTS = ['github.com', 'gitlab.com', 'codeberg.org', 'bitbucket.org', 'gitee.com', 'git.sr.ht']

const ALLOWED_ORIGINS = ['https://hrz6976.github.io']
// Local development: any port on loopback.
const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/

const ALLOWED_METHODS = 'GET, POST, OPTIONS'

// Request headers never forwarded to DeepSeek (hop-by-hop or identifying).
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

// Request headers forwarded to git hosts (allowlist).
const GIT_REQUEST_HEADERS = ['authorization', 'content-type', 'accept', 'git-protocol', 'user-agent', 'accept-encoding']
const DEFAULT_GIT_UA = 'git/isomorphic-git'

// Response headers never passed back to the browser.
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

// Always exposed, in addition to whatever the upstream response carries.
const BASE_EXPOSE_HEADERS = ['content-type', 'content-length', 'etag', 'x-ds-trace-id', 'www-authenticate', 'location', 'x-request-id']

const USAGE = `dsh-cors-relay

CORS relay for the DeepSeek Harness PWA (https://hrz6976.github.io/dsh/).

  /platform/<path>  -> https://platform.deepseek.com/<path>
  /harness/<path>   -> https://harness.deepseek.com/<path>
  /git/<host>/<repo>/(info/refs|git-upload-pack|git-receive-pack)
                    -> https://<host>/<repo>/...  (git smart HTTP only)
     git hosts: ${GIT_HOSTS.join(', ')}

Only requests from allowed origins are served.
`

function isAllowedOrigin(origin) {
  return ALLOWED_ORIGINS.includes(origin) || LOCAL_ORIGIN.test(origin)
}

function corsHeaders(origin) {
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': ALLOWED_METHODS,
    'access-control-max-age': '600',
    vary: 'origin',
  }
}

function text(body, status, extra = {}) {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...extra } })
}

function preflight(request, origin) {
  const headers = corsHeaders(origin)
  const requested = request.headers.get('access-control-request-headers')
  if (requested) headers['access-control-allow-headers'] = requested
  headers.vary = 'origin, access-control-request-headers, access-control-request-method'
  return new Response(null, { status: 204, headers })
}

function relayResponse(upstream, origin) {
  const headers = new Headers()
  const expose = new Set(BASE_EXPOSE_HEADERS)
  for (const [name, value] of upstream.headers) {
    const lower = name.toLowerCase()
    if (DROP_RESPONSE_HEADERS.has(lower) || lower.startsWith('access-control-')) continue
    headers.append(name, value)
    expose.add(lower)
  }
  for (const [name, value] of Object.entries(corsHeaders(origin))) headers.set(name, value)
  headers.set('access-control-expose-headers', [...expose].join(', '))
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers })
}

function hasBody(method) {
  return method !== 'GET' && method !== 'HEAD'
}

async function relayDeepSeek(request, url, target, rest, origin) {
  const headers = new Headers()
  for (const [name, value] of request.headers) {
    const lower = name.toLowerCase()
    if (DROP_REQUEST_HEADERS.has(lower)) continue
    if (DROP_REQUEST_PREFIXES.some((p) => lower.startsWith(p))) continue
    headers.append(name, value)
  }
  const upstream = await fetch(`${target}${rest}${url.search}`, {
    method: request.method,
    headers,
    body: hasBody(request.method) ? request.body : undefined,
    redirect: 'manual',
  })
  return relayResponse(upstream, origin)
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

async function relayGit(request, url, origin) {
  // /git/<host>/<rest>
  const match = /^\/git\/([^/]+)(\/.+)$/.exec(url.pathname)
  if (match === null) return text('not found', 404, corsHeaders(origin))
  const host = match[1].toLowerCase()
  const rest = match[2]
  if (!GIT_HOSTS.includes(host)) return text(`git host not allowed: ${host}`, 403, corsHeaders(origin))
  if (rest.includes('/../') || rest.includes('/./')) return text('bad path', 400, corsHeaders(origin))
  if (!isGitSmartHttp(request, rest, url)) {
    return text('only git smart-HTTP requests are relayed', 403, corsHeaders(origin))
  }

  const headers = new Headers()
  for (const name of GIT_REQUEST_HEADERS) {
    const value = request.headers.get(name)
    if (value !== null) headers.set(name, value)
  }
  if (!headers.has('user-agent') || !/^git\//i.test(headers.get('user-agent'))) {
    headers.set('user-agent', DEFAULT_GIT_UA)
  }

  const upstream = await fetch(`https://${host}${rest}${url.search}`, {
    method: request.method,
    headers,
    body: request.method === 'POST' ? request.body : undefined,
    // Follow redirects for ref discovery (renamed repos); a browser could not
    // follow a cross-origin redirect to the git host anyway. POST bodies are
    // streamed and cannot be replayed, so keep those manual.
    redirect: request.method === 'GET' ? 'follow' : 'manual',
  })
  return relayResponse(upstream, origin)
}

export default {
  async fetch(request) {
    const url = new URL(request.url)

    if (url.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
      return text(USAGE, 200)
    }

    const origin = request.headers.get('origin') ?? ''
    if (!isAllowedOrigin(origin)) return text('origin not allowed', 403)

    if (request.method === 'OPTIONS') return preflight(request, origin)
    if (request.method !== 'GET' && request.method !== 'POST') {
      return text('method not allowed', 405, { ...corsHeaders(origin), allow: ALLOWED_METHODS })
    }

    try {
      if (url.pathname.startsWith('/git/')) return await relayGit(request, url, origin)

      const match = /^\/(platform|harness)(\/.*)$/.exec(url.pathname)
      if (match !== null) return await relayDeepSeek(request, url, DEEPSEEK_TARGETS[match[1]], match[2], origin)
    } catch (error) {
      return text(`upstream fetch failed: ${error instanceof Error ? error.message : String(error)}`, 502, corsHeaders(origin))
    }

    return text('not found', 404, corsHeaders(origin))
  },
}
