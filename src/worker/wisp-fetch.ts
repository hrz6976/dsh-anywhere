import initEpoxy, {
  EpoxyClient,
  EpoxyClientOptions,
  type InitInput,
} from '@mercuryworkshop/epoxy-tls/minimal-epoxy'

const WISP_HANDSHAKE_TIMEOUT_MS = 15_000

export interface WispOptions {
  readonly wispUrl: string
  readonly loadWasm: () => InitInput | Promise<InitInput>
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

function bindStream(res: Response, signal: AbortSignal | undefined, release: (reusable: boolean) => void): Response {
  if (res.body === null) {
    release(true)
    return res
  }
  if (signal?.aborted) {
    void res.body.cancel(abortReason(signal)).catch(() => {})
    throw abortReason(signal)
  }
  const reader = res.body.getReader()
  let onAbort: (() => void) | null = null
  const cleanup = (reusable: boolean) => {
    if (onAbort !== null) signal?.removeEventListener('abort', onAbort)
    release(reusable)
  }
  const wrapped = new ReadableStream<Uint8Array>({
    start(controller) {
      if (!signal) return
      onAbort = () => {
        cleanup(false)
        controller.error(abortReason(signal))
        void reader.cancel(abortReason(signal)).catch(() => {})
      }
      signal.addEventListener('abort', onAbort, { once: true })
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          cleanup(true)
          controller.close()
          return
        }
        controller.enqueue(value)
      } catch (err) {
        cleanup(false)
        throw err
      }
    },
    async cancel(reason) {
      cleanup(false)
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

function createConnection(targetUrl: string) {
  let activeSocket: WebSocket | null = null
  let disposed = false

  function openWispTransport(retryHandshake = true): Promise<{ read: ReadableStream<ArrayBuffer>; write: WritableStream<Uint8Array> }> {
    return new Promise((resolve, reject) => {
      if (disposed) throw new Error('Wisp connection closed')
      const ws = new WebSocket(targetUrl)
      ws.binaryType = 'arraybuffer'
      activeSocket = ws
      let readCtrl: ReadableStreamDefaultController<ArrayBuffer> | null = null
      let settled = false
      const failHandshake = (reason: string) => {
        if (settled) return
        settled = true
        // Before open, no HTTP request has been sent. Retry once on the same configured relay.
        if (retryHandshake && activeSocket === ws) resolve(openWispTransport(false))
        else reject(new Error(reason))
      }
      const timer = setTimeout(() => {
        if (settled) return
        try { ws.close() } catch { /* ignore */ }
        failHandshake('Wisp WebSocket handshake timed out')
      }, WISP_HANDSHAKE_TIMEOUT_MS)

      const close = () => {
        try { ws.close() } catch { /* ignore */ }
      }
      const read = new ReadableStream<ArrayBuffer>({
        start(c) { readCtrl = c },
        cancel: close,
      })
      const write = new WritableStream<Uint8Array>({
        write(chunk) {
          if (ws.readyState !== WebSocket.OPEN) throw new Error('Wisp WebSocket is not open')
          ws.send(chunk as Uint8Array<ArrayBuffer>)
        },
        close,
        abort: close,
      })

      ws.addEventListener('open', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ read, write })
      })
      ws.addEventListener('message', (ev: MessageEvent) => {
        if (ev.data instanceof ArrayBuffer) {
          try { readCtrl?.enqueue(ev.data) } catch { /* stream closed */ }
        }
      })
      const handleDisconnect = (reason: string) => {
        clearTimeout(timer)
        try { readCtrl?.close() } catch { /* already closed */ }
        failHandshake(reason)
        if (activeSocket === ws) activeSocket = null
      }
      ws.addEventListener('close', () => { handleDisconnect('Wisp WebSocket closed during handshake') })
      ws.addEventListener('error', () => { handleDisconnect('Wisp WebSocket handshake failed') })
    })
  }

  const clientOpts = new EpoxyClientOptions()
  clientOpts.wisp_v2 = false
  clientOpts.udp_extension_required = false
  const client = new EpoxyClient(() => openWispTransport(), clientOpts)
  let pending = false
  return {
    async fetch(url: string, init: object) {
      pending = true
      try {
        return await client.fetch(url, init)
      } finally {
        pending = false
        if (disposed) client.free()
      }
    },
    get open() { return activeSocket?.readyState === WebSocket.OPEN },
    dispose() {
      disposed = true
      try { activeSocket?.close() } catch { /* ignore */ }
      activeSocket = null
      // A pending fetch borrows the Wasm client until the socket close reaches Epoxy.
      if (!pending) client.free()
    },
  }
}

export function createWispTransport(options: WispOptions) {
  const { loadWasm } = options
  let currentWispUrl = options.wispUrl
  // Concurrent TLS handshakes can stall on Epoxy's custom stream transport.
  // Give each live response its own connection and keep one idle for sequential requests.
  type Connection = ReturnType<typeof createConnection>
  const active = new Set<Connection>()
  let idle: Connection | null = null

  function reset(): void {
    idle?.dispose()
    idle = null
    for (const connection of active) connection.dispose()
    active.clear()
  }

  async function fetchViaWisp(
    reqInput: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const reqObj = isRequestLike(reqInput) ? reqInput : null
    if (!currentWispUrl) throw new TypeError('No Wisp proxy configured')
    const url = new URL(reqObj?.url ?? String(reqInput))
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

    if (signal?.aborted) throw abortReason(signal)
    if (idle && !idle.open) {
      idle.dispose()
      idle = null
    }
    const connection = idle ?? createConnection(currentWispUrl)
    idle = null
    active.add(connection)
    const release = (reusable: boolean) => {
      if (!active.delete(connection)) return
      if (reusable && connection.open && !idle) idle = connection
      else connection.dispose()
    }
    try {
      const raw = connection.fetch(url.href, epoxyOpts)
      const res = await raceSignal(raw, signal, () => {
        void raw.then(r => r.body?.cancel()).catch(() => {})
      })
      if (redirect === 'error' && res.status >= 300 && res.status < 400) {
        await res.body?.cancel()
        throw new TypeError('Unexpected redirect')
      }
      return bindStream(res, signal, release)
    } catch (error) {
      release(false)
      throw error
    }
  }

  return {
    fetch: fetchViaWisp,
    setWispUrl(nextUrl: string) {
      if (nextUrl === currentWispUrl) return
      currentWispUrl = nextUrl
      reset()
    },
    dispose: reset,
  }
}
