/**
 * Adaptive `fetch` transport for `dsh-host`:
 *
 * 1. Same-origin, non-HTTP(S), and loopback/private/LAN URLs always use native browser `fetch`.
 * 2. Cross-origin HTTP(S) requests try native browser `fetch` first and remember reachable CORS
 *    origins (`'direct'`), keeping zero-overhead browser networking whenever possible.
 * 3. Known non-CORS DeepSeek account origins (`platform.deepseek.com`, `harness.deepseek.com`) and
 *    any cross-origin request that fails with a network/CORS `TypeError` (or returns an
 *    `opaqueredirect` when `redirect: 'manual'` is requested) lazily load `@mercuryworkshop/epoxy-tls`
 *    (`minimal`, single-threaded `rustls` + `hyper` WASM) and tunnel end-to-end TLS over `/_relay/wisp/`.
 */
import initEpoxy, {
  EpoxyClient,
  EpoxyClientOptions,
  type InitInput,
} from '@mercuryworkshop/epoxy-tls/minimal-epoxy'
import { normalizeCustomWispUrl, resolveWispUrl, type NetworkConfigStatus } from '../shared/protocol.ts'

export type OriginRouteMode = 'direct' | 'wisp'

const NETWORK_CONFIG_FILE = 'home/network.json'
const DEFAULT_VFS_ROOT = '/dsh'

export interface NetworkConfigVfs {
  existsSync(path: string): boolean
  readFileSync(path: string): Uint8Array | string
  mkdirSync(path: string, options?: { recursive?: boolean }): void
  writeFileSync(path: string, data: Uint8Array, options?: { mode?: number }): void
  unlinkSync(path: string): void
}

/** Origins known to omit `Access-Control-Allow-Origin` (routed straight to Wisp without a failing preflight). */
const PRESET_WISP_ORIGINS: readonly string[] = [
  'https://platform.deepseek.com',
  'https://harness.deepseek.com',
]

const WISP_HANDSHAKE_TIMEOUT_MS = 15_000

export interface SmartFetchOptions {
  readonly nativeFetch: typeof fetch
  readonly selfOrigin: string
  readonly wispUrl: string
  readonly loadWasm: () => InitInput | Promise<InitInput>
  readonly presetWispOrigins?: readonly string[]
}

export interface SmartFetchController {
  readonly fetch: typeof fetch
  readonly originModes: Map<string, OriginRouteMode>
  getWispUrl(): string
  setWispUrl(nextUrl: string): void
  dispose(): void
}

/** True for loopback, RFC1918, link-local, CGNAT, and IPv6 local addresses that must stay on the client. */
export function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0.0.0.0' || host === '::') {
    return true
  }
  if (/^fe[89ab][0-9a-f]:/.test(host) || /^f[cd][0-9a-f]{2}:/.test(host)) {
    return true
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4 === null) return false
  const a = Number(ipv4[1])
  const b = Number(ipv4[2])
  if (a === 127 || a === 10 || a === 0) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

function isReplayableBody(body: BodyInit | null | undefined): boolean {
  if (body === undefined || body === null) return true
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) return false
  return true
}

function isRequestLike(input: RequestInfo | URL): input is Request {
  return typeof input === 'object' && input !== null && !(input instanceof URL) && 'url' in input && 'headers' in input
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

function raceSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined, onAbort?: () => void): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    onAbort?.()
    return Promise.reject(abortReason(signal))
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = () => {
      onAbort?.()
      reject(abortReason(signal))
    }
    signal.addEventListener('abort', handleAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', handleAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', handleAbort)
        reject(error)
      },
    )
  })
}

function bindStreamAbort(res: Response, signal: AbortSignal | undefined): Response {
  if (signal === undefined || res.body === null) return res
  if (signal.aborted) {
    void res.body.cancel(abortReason(signal)).catch(() => {})
    throw abortReason(signal)
  }
  const reader = res.body.getReader()
  let onAbort: (() => void) | null = null
  const cleanup = () => {
    if (onAbort !== null) {
      signal.removeEventListener('abort', onAbort)
      onAbort = null
    }
  }
  const wrapped = new ReadableStream<Uint8Array>({
    start(controller) {
      onAbort = () => {
        cleanup()
        controller.error(abortReason(signal))
        void reader.cancel(abortReason(signal)).catch(() => {})
      }
      signal.addEventListener('abort', onAbort, { once: true })
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          cleanup()
          controller.close()
          return
        }
        controller.enqueue(value)
      } catch (err) {
        cleanup()
        throw err
      }
    },
    async cancel(reason) {
      cleanup()
      await reader.cancel(reason).catch(() => {})
    },
  })
  const proxied = new Response(wrapped, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  })
  if (res.url) Object.defineProperty(proxied, 'url', { value: res.url })
  if (res.redirected) Object.defineProperty(proxied, 'redirected', { value: true })
  return proxied
}

let wasmInitPromise: Promise<void> | null = null

function ensureEpoxyWasm(loadWasm: () => InitInput | Promise<InitInput>): Promise<void> {
  if (wasmInitPromise !== null) return wasmInitPromise
  wasmInitPromise = initEpoxy({ module_or_path: Promise.resolve().then(loadWasm) }).catch((err: unknown) => {
    wasmInitPromise = null
    throw err
  })
  return wasmInitPromise
}

export function createSmartFetch(options: SmartFetchOptions): SmartFetchController {
  const { nativeFetch, selfOrigin, loadWasm } = options
  let currentWispUrl = options.wispUrl
  const presets = options.presetWispOrigins ?? PRESET_WISP_ORIGINS
  const originModes = new Map<string, OriginRouteMode>()
  const seedPresets = () => {
    for (const origin of presets) originModes.set(origin, 'wisp')
  }
  seedPresets()

  let client: EpoxyClient | null = null
  let wsAlive = false
  let activeSocket: WebSocket | null = null

  function resetClient(): void {
    wsAlive = false
    try { activeSocket?.close() } catch { /* ignore */ }
    activeSocket = null
    if (client !== null) {
      try { client.free() } catch { /* ignore */ }
      client = null
    }
  }

  function openWispTransport(): Promise<{ read: ReadableStream<ArrayBuffer>; write: WritableStream<Uint8Array> }> {
    const targetUrl = currentWispUrl
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(targetUrl)
      ws.binaryType = 'arraybuffer'
      activeSocket = ws
      let readCtrl: ReadableStreamDefaultController<ArrayBuffer> | null = null
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        wsAlive = false
        try { ws.close() } catch { /* ignore */ }
        reject(new Error('Wisp WebSocket handshake timed out'))
      }, WISP_HANDSHAKE_TIMEOUT_MS)

      const read = new ReadableStream<ArrayBuffer>({
        start(c) { readCtrl = c },
        cancel() {
          if (activeSocket === ws) wsAlive = false
          try { ws.close() } catch { /* ignore */ }
        },
      })
      const write = new WritableStream<Uint8Array>({
        write(chunk) {
          if (ws.readyState !== WebSocket.OPEN) throw new Error('Wisp WebSocket is not open')
          ws.send(chunk as Uint8Array<ArrayBuffer>)
        },
        close() {
          if (activeSocket === ws) wsAlive = false
          try { ws.close() } catch { /* ignore */ }
        },
        abort() {
          if (activeSocket === ws) wsAlive = false
          try { ws.close() } catch { /* ignore */ }
        },
      })

      ws.addEventListener('open', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        wsAlive = true
        resolve({ read, write })
      })
      ws.addEventListener('message', (ev: MessageEvent) => {
        if (ev.data instanceof ArrayBuffer) {
          try { readCtrl?.enqueue(ev.data) } catch { /* stream closed */ }
        }
      })
      const handleDisconnect = (reason: string) => {
        clearTimeout(timer)
        if (activeSocket === ws) wsAlive = false
        try { readCtrl?.close() } catch { /* already closed */ }
        if (!settled) {
          settled = true
          reject(new Error(reason))
        }
      }
      ws.addEventListener('close', () => { handleDisconnect('Wisp WebSocket closed during handshake') })
      ws.addEventListener('error', () => { handleDisconnect('Wisp WebSocket handshake failed') })
    })
  }

  function getOrCreateClient(forceNew = false): EpoxyClient {
    if (!forceNew && client !== null && wsAlive) return client
    if (client !== null) {
      try { client.free() } catch { /* ignore */ }
      client = null
    }
    const clientOpts = new EpoxyClientOptions()
    clientOpts.wisp_v2 = false
    clientOpts.udp_extension_required = false
    client = new EpoxyClient(() => openWispTransport(), clientOpts)
    return client
  }

  async function fetchViaWisp(
    url: URL,
    reqInput: RequestInfo | URL,
    init: RequestInit | undefined,
    onUpstreamReached: () => void,
  ): Promise<Response> {
    const reqObj = isRequestLike(reqInput) ? reqInput : null
    const signal = init?.signal ?? reqObj?.signal ?? undefined
    if (signal?.aborted) throw abortReason(signal)

    await ensureEpoxyWasm(loadWasm)
    if (signal?.aborted) throw abortReason(signal)

    const method = (init?.method ?? reqObj?.method ?? 'GET').toUpperCase()
    const headers = new Headers(init?.headers ?? reqObj?.headers ?? undefined)
    const redirect = init?.redirect ?? reqObj?.redirect ?? 'follow'
    const epoxyRedirect = redirect === 'error' ? 'manual' : redirect

    let body: BodyInit | Uint8Array | undefined
    if (method !== 'GET' && method !== 'HEAD') {
      if (init?.body !== undefined && init.body !== null) {
        if (init.body instanceof URLSearchParams) {
          body = init.body.toString()
          if (!headers.has('content-type')) {
            headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8')
          }
        } else if (ArrayBuffer.isView(init.body)) {
          body = new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength)
        } else {
          body = init.body
        }
      } else if (reqObj !== null && reqObj.body !== null) {
        body = new Uint8Array(await reqObj.arrayBuffer())
      }
    }

    const headerRecord: Record<string, string> = {}
    headers.forEach((value, key) => { headerRecord[key] = value })

    const epoxyOpts: Record<string, unknown> = {
      method,
      headers: headerRecord,
      redirect: epoxyRedirect,
      ...(body !== undefined ? { body } : {}),
    }

    const canRetrySocket = !(typeof ReadableStream !== 'undefined' && body instanceof ReadableStream)
    const runAttempt = async (forceNew: boolean): Promise<Response> => {
      const active = getOrCreateClient(forceNew)
      const rawPromise = active.fetch(url.href, epoxyOpts)
      let aborted = false
      const res = await raceSignal(rawPromise, signal, () => {
        aborted = true
        void rawPromise.then(r => r.body?.cancel()).catch(() => {})
      })
      if (aborted) {
        await res.body?.cancel().catch(() => {})
        throw abortReason(signal!)
      }
      return res
    }

    let res: Response
    const hadLiveSocket = client !== null && wsAlive
    try {
      res = await runAttempt(false)
    } catch (err) {
      if (signal?.aborted || !hadLiveSocket || !canRetrySocket || wsAlive) throw err
      // Existing multiplexed WebSocket dropped mid-flight (e.g. idle timeout); reconnect once cleanly.
      res = await runAttempt(true)
    }

    onUpstreamReached()
    if (redirect === 'error' && res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {})
      throw new TypeError('Failed to fetch: unexpected redirect')
    }
    return bindStreamAbort(res, signal)
  }

  const smartFetch: typeof fetch = async function smartFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    if (currentWispUrl === '') return await nativeFetch(input, init)

    const rawHref = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    let url: URL
    try {
      url = new URL(rawHref, selfOrigin || undefined)
    } catch {
      return await nativeFetch(input, init)
    }

    if ((url.protocol !== 'http:' && url.protocol !== 'https:')
      || url.origin === selfOrigin
      || isLocalOrPrivateHost(url.hostname)) {
      return await nativeFetch(input, init)
    }

    const markWisp = () => { originModes.set(url.origin, 'wisp') }
    if (originModes.get(url.origin) === 'wisp') {
      return await fetchViaWisp(url, input, init, markWisp)
    }

    const reqObj = isRequestLike(input) ? input : null
    const signal = init?.signal ?? reqObj?.signal ?? undefined
    const redirect = init?.redirect ?? reqObj?.redirect ?? 'follow'
    const canReplay = init?.body !== undefined
      ? isReplayableBody(init.body)
      : !(reqObj !== null && reqObj.body !== null && reqObj.bodyUsed)
    const backup = canReplay && reqObj !== null && init?.body === undefined && reqObj.body !== null
      ? reqObj.clone()
      : null

    try {
      const res = await nativeFetch(input, init)
      if (redirect === 'manual' && res.type === 'opaqueredirect' && canReplay) {
        await res.body?.cancel().catch(() => {})
        return await fetchViaWisp(url, backup ?? input, init, () => {})
      }
      void backup?.body?.cancel().catch(() => {})
      if (!originModes.has(url.origin)) originModes.set(url.origin, 'direct')
      return res
    } catch (err) {
      if (!(err instanceof TypeError) || signal?.aborted || !canReplay) {
        void backup?.body?.cancel().catch(() => {})
        throw err
      }
      try {
        return await fetchViaWisp(url, backup ?? input, init, markWisp)
      } catch (wispErr) {
        // Preserve redirect: 'error' rejection once Wisp confirmed upstream reachability; otherwise surface original fetch TypeError.
        if (originModes.get(url.origin) === 'wisp') throw wispErr
        throw err
      }
    }
  }

  return {
    fetch: smartFetch,
    originModes,
    getWispUrl: () => currentWispUrl,
    setWispUrl(nextUrl: string) {
      if (nextUrl === currentWispUrl) return
      currentWispUrl = nextUrl
      resetClient()
      originModes.clear()
      seedPresets()
    },
    dispose() {
      resetClient()
    },
  }
}

let activeController: SmartFetchController | null = null
let customWispUrlState: string | null = null

function configFilePath(root = DEFAULT_VFS_ROOT): string {
  return `${root.replace(/\/+$/, '')}/${NETWORK_CONFIG_FILE}`
}

function defaultWorkerWispUrl(): string {
  return typeof self !== 'undefined' && typeof self.location?.origin === 'string'
    ? resolveWispUrl(self.location.origin)
    : ''
}

/** Return the active Wisp endpoint URL (user-configured override if set, otherwise the built-in default). */
export function getEffectiveWispUrl(): string {
  return customWispUrlState ?? defaultWorkerWispUrl()
}

export function getNetworkConfigStatus(): NetworkConfigStatus {
  const defaultWispUrl = defaultWorkerWispUrl()
  return {
    customWispUrl: customWispUrlState,
    effectiveWispUrl: customWispUrlState ?? defaultWispUrl,
    defaultWispUrl,
  }
}

/** Hydrate persisted custom Wisp proxy URL from `/dsh/home/network.json` before Cordis boots. */
export function loadNetworkConfigState(vfs: NetworkConfigVfs, root = DEFAULT_VFS_ROOT): void {
  customWispUrlState = null
  const path = configFilePath(root)
  if (vfs.existsSync(path)) {
    try {
      const raw = vfs.readFileSync(path)
      const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
      const parsed = JSON.parse(text) as { wispUrl?: unknown } | null
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.wispUrl === 'string') {
        customWispUrlState = normalizeCustomWispUrl(parsed.wispUrl)
      }
    } catch {
      customWispUrlState = null
    }
  }
  activeController?.setWispUrl(getEffectiveWispUrl())
}

/** Reset in-memory network override (used when browser storage is cleared). */
export function resetNetworkConfigState(): void {
  customWispUrlState = null
  activeController?.setWispUrl(getEffectiveWispUrl())
}

/** Save or clear the custom Wisp proxy URL in `/dsh/home/network.json` and hot-swap active `fetch`. */
export function setNetworkConfigState(
  vfs: NetworkConfigVfs,
  rawWispUrl: string | null | undefined,
  root = DEFAULT_VFS_ROOT,
): { status: NetworkConfigStatus; changed: boolean } {
  const normalized = normalizeCustomWispUrl(rawWispUrl)
  const prevEffective = getEffectiveWispUrl()
  customWispUrlState = normalized
  const path = configFilePath(root)
  if (normalized === null) {
    if (vfs.existsSync(path)) {
      try { vfs.unlinkSync(path) } catch { /* ignore */ }
    }
  } else {
    const dir = path.slice(0, path.lastIndexOf('/'))
    vfs.mkdirSync(dir, { recursive: true })
    const bytes = new TextEncoder().encode(`${JSON.stringify({ wispUrl: normalized }, null, 2)}\n`)
    vfs.writeFileSync(path, bytes, { mode: 0o644 })
  }
  const nextEffective = getEffectiveWispUrl()
  activeController?.setWispUrl(nextEffective)
  return { status: getNetworkConfigStatus(), changed: nextEffective !== prevEffective }
}

/** Install direct-first `fetch` with automatic Wisp (`epoxy-tls`) fallback on `globalThis.fetch`. */
export function installWispFallbackFetch(): SmartFetchController {
  const nativeFetch = globalThis.fetch.bind(globalThis)
  const selfOrigin = self.location.origin
  const wasmUrl = new URL('../vm/epoxy.wasm', self.location.href).href
  const controller = createSmartFetch({
    nativeFetch,
    selfOrigin,
    wispUrl: getEffectiveWispUrl(),
    loadWasm: () => nativeFetch(wasmUrl),
  })
  activeController = controller
  globalThis.fetch = controller.fetch
  return controller
}
