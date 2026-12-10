/**
 * Direct-first `globalThis.fetch` for the `dsh-host` Worker, backed by the shared Tailscale WASM
 * Worker (`src/worker/tailscale/worker.ts`).
 *
 * Routing policy:
 * 1. Same-origin, non-HTTP(S), and loopback (`localhost`, `127.0.0.0/8`, `::1`) always use native
 *    `fetch`. (Unlike RFC1918/loopback, Tailscale's CGNAT `100.64.0.0/10` and ULA
 *    `fd7a:115c:a1e0::/48` are NEVER treated as local.)
 * 2. Tailnet destinations (`*.ts.net`, CGNAT/ULA addresses, or any MagicDNS peer name from
 *    `netMap`) always route through Tailscale (`client.fetch(...)` — full WireGuard + Go TLS).
 * 3. Public HTTP(S) goes to the Settings-selected backend: `nextFetch` (the Wisp egress) by
 *    default, or — when `tailscale` is selected and an Exit Node is configured — native `fetch`
 *    first with preset / CORS-blocked origins replayed through the Exit Node.
 */
import type { TailscaleWorkerClient } from './tailscale/client.ts'
import type { TailscaleNetMap, TailscaleStatus } from './tailscale/protocol.ts'
import type { NetworkBackendKind } from '../shared/protocol.ts'
import { isLoopbackHost, isTailnetHost } from './net/address.ts'

export type OriginRouteMode = 'direct' | 'tailscale'

const PRESET_PROXY_ORIGINS: ReadonlySet<string> = new Set([
  'https://platform.deepseek.com',
  'https://harness.deepseek.com',
  'https://api-internal.deepseek.com',
])

export interface TailscaleSmartFetchDeps {
  nativeFetch: typeof fetch
  /** Public egress used when Tailscale is not the selected backend (the Wisp direct-first fetch). */
  nextFetch: typeof fetch
  pageOrigin: string
  getClient: () => TailscaleWorkerClient | null
  getStatus: () => TailscaleStatus | null
  getBackend: () => NetworkBackendKind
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

/** Whether public browser traffic should fall back to the selected Exit Node. */
function exitNodeFetchAvailable(status: TailscaleStatus | null, backend: NetworkBackendKind): boolean {
  if (backend !== 'tailscale') return false
  if (!status || status.ipnState !== 'Running') return false
  return Boolean(status.config.exitNodeId)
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
          `Cannot reach tailnet host "${url.hostname}": Tailscale is not connected. Connect it under Settings → DSH Anywhere → Private networks.`,
        )
      }
      return await client.fetch(input, init)
    }

    if (client === null || !exitNodeFetchAvailable(status, deps.getBackend())) {
      return await deps.nextFetch(input, init)
    }
    const cached = originModes.get(url.origin)

    if (cached === 'tailscale' || PRESET_PROXY_ORIGINS.has(url.origin)) {
      return await client.fetch(input, init)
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
        return await client.fetch(nativeInput, replayInit)
      }
      if (cached === undefined) originModes.set(url.origin, 'direct')
      return res
    } catch (err: unknown) {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
      if (signal?.aborted) throw err
      if (!(err instanceof TypeError)) throw err

      originModes.set(url.origin, 'tailscale')
      const replayInit = replayBody ? { ...nativeInit, body: replayBody } : nativeInit
      return await client.fetch(nativeInput, replayInit)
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
let activeBackend: NetworkBackendKind = 'wisp'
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
        activeStatus = evt.status
        if (prevExit !== evt.status.config.exitNodeId) installedClearCache?.()
      }
    })
    void client.getStatus().then((s) => { activeStatus = s }, () => {})
  }
}

/** The Settings-selected public egress. Changing it invalidates cached per-origin routes. */
export function setTailscaleFetchBackend(backend: NetworkBackendKind): void {
  if (backend === activeBackend) return
  activeBackend = backend
  installedClearCache?.()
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
    getBackend: () => activeBackend,
  })
  installedClearCache = smart.clearCache
  globalThis.fetch = smart.fetch
}
