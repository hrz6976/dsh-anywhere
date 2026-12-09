/**
 * Direct-first `globalThis.fetch` for the `dsh-host` Worker backed by the
 * shared Tailscale WASM Worker (`src/worker/tailscale/worker.ts`).
 *
 * Routing policy:
 * 1. Same-origin, non-HTTP(S), and loopback (`localhost`, `127.0.0.0/8`, `::1`)
 *    always use native `fetch`. (Unlike RFC1918/loopback, Tailscale's CGNAT
 *    `100.64.0.0/10` and ULA `fd7a:115c:a1e0::/48` are NEVER treated as local.)
 * 2. Tailnet destinations (`*.ts.net`, `100.64.0.0/10`, `fd7a:115c:a1e0::/48`,
 *    or any MagicDNS peer name from `netMap`) always route through Tailscale
 *    (`client.fetch(0, ...)` — full WireGuard + Go TLS, zero CORS).
 * 3. Public HTTP(S) goes to `next` (the Wisp direct-first fetch, the default
 *    public egress) unless the user has **explicitly opted in** to the Tailscale
 *    Exit Node (`routeBrowserFetchThroughExitNode`), in which case native fetch is
 *    tried first and preset / CORS-blocked origins replay through the Exit Node.
 */
import type { TailscaleWorkerClient } from './tailscale/client.ts'
import type { TailscaleNetMap, TailscaleStatus } from './tailscale/protocol.ts'

export type OriginRouteMode = 'direct' | 'tailscale'

const PRESET_PROXY_ORIGINS: ReadonlySet<string> = new Set([
  'https://platform.deepseek.com',
  'https://harness.deepseek.com',
  'https://api-internal.deepseek.com',
])

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1') return true
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (!ipv4) return false
  return Number(ipv4[1]) === 127
}

export function isTailscaleIp(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (h.startsWith('fd7a:115c:a1e0:')) return true
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (!ipv4) return false
  const a = Number(ipv4[1])
  const b = Number(ipv4[2])
  // Tailscale CGNAT range: 100.64.0.0/10 (100.64.0.0 – 100.127.255.255).
  return a === 100 && b >= 64 && b <= 127
}

export function isTailnetHost(hostname: string, netMap: TailscaleNetMap | null): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '')
  if (h === '') return false
  if (isTailscaleIp(h)) return true
  if (h.endsWith('.ts.net')) return true
  if (netMap !== null) {
    for (const peer of netMap.peers) {
      const dns = peer.name.toLowerCase().replace(/\.$/, '')
      const short = dns.split('.')[0] ?? ''
      const host = peer.hostName.toLowerCase()
      if (h === dns || (short !== '' && h === short) || (host !== '' && h === host)) {
        return true
      }
    }
  }
  return false
}

export interface TailscaleSmartFetchDeps {
  nativeFetch: typeof fetch
  /** Public egress used when the Exit Node is not opted in (the Wisp direct-first fetch). */
  nextFetch: typeof fetch
  pageOrigin: string
  getClient: () => TailscaleWorkerClient | null
  getStatus: () => TailscaleStatus | null
}

function resolveTargetUrl(input: RequestInfo | URL, baseHref: string): URL | null {
  const raw = typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.href
      : input.url
  try {
    return new URL(raw, baseHref)
  } catch {
    return null
  }
}

function exitNodeBrowserFetchAllowed(status: TailscaleStatus | null): boolean {
  if (!status || status.ipnState !== 'Running') return false
  return Boolean(status.config.exitNodeId && status.config.routeBrowserFetchThroughExitNode)
}

export function createTailscaleSmartFetch(deps: TailscaleSmartFetchDeps): {
  fetch: typeof fetch
  originModes: Map<string, OriginRouteMode>
  clearCache: () => void
} {
  const originModes = new Map<string, OriginRouteMode>()

  async function smartFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = resolveTargetUrl(input, deps.pageOrigin || 'http://localhost/')
    if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
      return await deps.nativeFetch(input, init)
    }
    if (deps.pageOrigin && url.origin === deps.pageOrigin) {
      return await deps.nativeFetch(input, init)
    }
    if (isLoopbackHost(url.hostname)) {
      return await deps.nativeFetch(input, init)
    }

    const status = deps.getStatus()
    const client = deps.getClient()

    if (isTailnetHost(url.hostname, status?.netMap ?? null)) {
      if (!client || status?.ipnState !== 'Running') {
        throw new TypeError(
          `Cannot reach tailnet host "${url.hostname}": Tailscale is not connected. Sign in under Settings → Network.`,
        )
      }
      return await client.fetch(0, input, init)
    }

    if (client === null || !exitNodeBrowserFetchAllowed(status)) {
      return await deps.nextFetch(input, init)
    }
    const cached = originModes.get(url.origin)

    if ((cached === 'tailscale' || PRESET_PROXY_ORIGINS.has(url.origin))) {
      return await client.fetch(0, input, init)
    }

    const reqMethod = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const reqRedirect = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow')

    // Capture replayable body before trying nativeFetch when exit-node fallback is enabled.
    let replayBody: Uint8Array<ArrayBuffer> | undefined
    let nativeInput: RequestInfo | URL = input
    let nativeInit: RequestInit | undefined = init
    if (reqMethod !== 'GET' && reqMethod !== 'HEAD') {
      const rawBody = init?.body !== undefined ? init.body : (input instanceof Request ? input.body : undefined)
      if (rawBody !== undefined && rawBody !== null) {
        const buf = await new Response(rawBody).arrayBuffer()
        replayBody = new Uint8Array(buf)
        if (input instanceof Request) {
          const hdrs = new Headers(input.headers)
          if (init?.headers) new Headers(init.headers).forEach((v, k) => hdrs.set(k, v))
          nativeInput = input.url
          nativeInit = {
            ...init,
            method: reqMethod,
            headers: hdrs,
            redirect: reqRedirect,
            signal: init?.signal ?? input.signal,
            body: replayBody.slice(),
          }
        } else {
          nativeInit = { ...init, body: replayBody.slice() }
        }
      }
    }

    try {
      const res = await deps.nativeFetch(nativeInput, nativeInit)
      if (reqRedirect === 'manual' && res.type === 'opaqueredirect') {
        originModes.set(url.origin, 'tailscale')
        const replayInit = replayBody ? { ...nativeInit, body: replayBody } : nativeInit
        return await client.fetch(0, nativeInput, replayInit)
      }
      if (cached === undefined) originModes.set(url.origin, 'direct')
      return res
    } catch (err: unknown) {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
      if (signal?.aborted) throw err
      if (!(err instanceof TypeError)) throw err

      originModes.set(url.origin, 'tailscale')
      const replayInit = replayBody ? { ...nativeInit, body: replayBody } : nativeInit
      return await client.fetch(0, nativeInput, replayInit)
    }
  }

  return {
    fetch: smartFetch as typeof fetch,
    originModes,
    clearCache: () => { originModes.clear() },
  }
}

let activeClient: TailscaleWorkerClient | null = null
let activeStatus: TailscaleStatus | null = null
let unsubscribeStatus: (() => void) | null = null
let installedClearCache: (() => void) | null = null

export function attachTailscaleFetchClient(client: TailscaleWorkerClient | null): void {
  unsubscribeStatus?.()
  unsubscribeStatus = null
  activeClient = client
  activeStatus = client?.status ?? null
  installedClearCache?.()

  if (client !== null) {
    unsubscribeStatus = client.onEvent((evt) => {
      if (evt.event === 'status') {
        const prevExit = activeStatus?.config.exitNodeId
        const prevOptIn = activeStatus?.config.routeBrowserFetchThroughExitNode
        activeStatus = evt.status
        if (
          prevExit !== evt.status.config.exitNodeId
          || prevOptIn !== evt.status.config.routeBrowserFetchThroughExitNode
        ) {
          installedClearCache?.()
        }
      }
    })
    void client.getStatus().then((s) => { activeStatus = s }, () => {})
  }
}

export function resetTailscaleFetchCache(): void {
  installedClearCache?.()
}

/** Layer the Tailscale overlay over the already-installed (Wisp) `globalThis.fetch`. */
export function installTailscaleFetch(nativeFetch: typeof fetch): void {
  const nextFetch = globalThis.fetch
  const pageOrigin = typeof self !== 'undefined' && self.location?.origin ? self.location.origin : ''
  const smart = createTailscaleSmartFetch({
    nativeFetch,
    nextFetch,
    pageOrigin,
    getClient: () => activeClient,
    getStatus: () => activeStatus,
  })
  installedClearCache = smart.clearCache
  globalThis.fetch = smart.fetch
}
