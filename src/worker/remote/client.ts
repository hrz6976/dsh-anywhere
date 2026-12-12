/**
 * Typed client for the Dedicated Remote SSH Worker (`src/worker/remote/worker.ts`).
 */
import type {
  RemoteConnectionWebSocket,
  RemoteConnectionWebSocketEventMap,
  RemoteHttpResponseHeaders,
  RemoteRpcRequest,
  RemoteSshConnectOptions,
  RemoteSshConnectResult,
  RemoteSshExecResult,
  RemoteWorkerEvent,
  RemoteWorkerOutbound,
} from './protocol.ts'

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
}

interface ActiveFetchStream {
  resolveResponse: (res: Response) => void
  rejectResponse: (err: Error) => void
  controller: ReadableStreamDefaultController<Uint8Array> | null
  headersReceived: boolean
  settled: boolean
  abortCleanup?: () => void
}

interface ActiveWsBridge {
  onOpen: () => void
  onMessage: (data: string | Uint8Array, isBinary: boolean) => void
  onClose: (code: number, reason: string) => void
  onError: (error: string) => void
}

const WS_CONNECTING = 0
const WS_OPEN = 1
const WS_CLOSING = 2
const WS_CLOSED = 3

interface MessageEndpoint {
  postMessage(message: unknown, transfer?: Transferable[]): void
  addEventListener(type: 'message', listener: (event: MessageEvent<RemoteWorkerOutbound>) => void): void
  terminate?(): void
  close?(): void
  start?(): void
}

export class RemoteSshWorkerClient {
  private readonly endpoint: MessageEndpoint
  private nextRpcId = 1
  private nextFetchId = 1
  private nextWsId = 1

  private readonly pending = new Map<number, PendingRpc>()
  private readonly fetches = new Map<number, ActiveFetchStream>()
  private readonly sockets = new Map<number, ActiveWsBridge>()
  private readonly listeners = new Set<(evt: RemoteWorkerEvent) => void>()

  constructor(endpoint: Worker | MessagePort) {
    this.endpoint = endpoint as unknown as MessageEndpoint
    this.endpoint.addEventListener('message', (event) => {
      this.handleMessage(event.data)
    })
    this.endpoint.start?.()
  }

  onEvent(listener: (evt: RemoteWorkerEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private call<T>(op: string, payload?: unknown, transfer?: Transferable[]): Promise<T> {
    const id = this.nextRpcId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      })
      const req: RemoteRpcRequest = { kind: 'req', id, op, payload }
      if (transfer && transfer.length > 0) this.endpoint.postMessage(req, transfer)
      else this.endpoint.postMessage(req)
    })
  }

  private handleMessage(msg: RemoteWorkerOutbound): void {
    if (!msg || typeof msg !== 'object') return
    if (msg.kind === 'res') {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      if (msg.ok) p.resolve(msg.result)
      else p.reject(new Error(msg.error))
      return
    }
    if (msg.kind !== 'evt') return

    switch (msg.event) {
      case 'httpHeaders':
        this.handleHttpHeaders(msg.fetchId, msg.headers)
        return
      case 'httpChunk':
        this.fetches.get(msg.fetchId)?.controller?.enqueue(msg.chunk)
        return
      case 'httpDone': {
        const st = this.fetches.get(msg.fetchId)
        if (st) {
          this.fetches.delete(msg.fetchId)
          st.settled = true
          st.abortCleanup?.()
          try { st.controller?.close() } catch { /* already closed */ }
        }
        return
      }
      case 'httpError': {
        const st = this.fetches.get(msg.fetchId)
        if (st) {
          this.fetches.delete(msg.fetchId)
          st.settled = true
          st.abortCleanup?.()
          const err = new Error(msg.error)
          if (!st.headersReceived) st.rejectResponse(err)
          else {
            try { st.controller?.error(err) } catch { /* already errored */ }
          }
        }
        return
      }
      case 'wsOpen':
        this.sockets.get(msg.wsId)?.onOpen()
        return
      case 'wsMessage':
        this.sockets.get(msg.wsId)?.onMessage(msg.data, msg.isBinary)
        return
      case 'wsClose': {
        const ws = this.sockets.get(msg.wsId)
        this.sockets.delete(msg.wsId)
        ws?.onClose(msg.code, msg.reason)
        return
      }
      case 'wsError':
        this.sockets.get(msg.wsId)?.onError(msg.error)
        return
    }

    for (const listener of this.listeners) listener(msg)
  }

  private handleHttpHeaders(fetchId: number, info: RemoteHttpResponseHeaders): void {
    const st = this.fetches.get(fetchId)
    if (!st || st.headersReceived) return
    st.headersReceived = true

    const headers = new Headers()
    for (const [k, v] of info.headers) {
      try { headers.append(k, v) } catch { /* ignore invalid header names */ }
    }

    const bodyLessStatus = info.status === 204 || info.status === 205 || info.status === 304
    let body: ReadableStream<Uint8Array> | null = null
    if (!bodyLessStatus) {
      body = new ReadableStream<Uint8Array>({
        start: (controller) => { st.controller = controller },
        cancel: () => {
          if (!st.settled) {
            st.settled = true
            st.abortCleanup?.()
            this.fetches.delete(fetchId)
            void this.call('httpAbort', { fetchId }).catch(() => {})
          }
        },
      })
    }

    const res = new Response(body, {
      status: info.status,
      statusText: info.statusText,
      headers,
    })
    Object.defineProperty(res, 'url', { value: info.url, configurable: true })
    st.resolveResponse(res)
  }

  attachEasyTierPort(port: MessagePort): Promise<{ attached: boolean }> {
    return this.call('attachEasyTierPort', { port }, [port])
  }

  attachTailscalePort(port: MessagePort | null): Promise<{ attached: boolean }> {
    return this.call('attachTailscalePort', { port }, port !== null ? [port] : undefined)
  }

  sshConnect(opts: RemoteSshConnectOptions): Promise<RemoteSshConnectResult> {
    return this.call('sshConnect', opts)
  }

  sshRespondHostKey(requestId: string, accepted: boolean): Promise<{ ok: true }> {
    return this.call('sshRespondHostKey', { requestId, accepted })
  }

  sshExec(connId: number, command: string, timeoutMs?: number): Promise<RemoteSshExecResult> {
    return this.call('sshExec', { connId, command, timeoutMs })
  }

  sshPing(connId: number, timeoutMs?: number): Promise<boolean> {
    return this.call('sshPing', { connId, timeoutMs })
  }

  sshOpenHttpSession(connId: number, remotePort: number, token?: string): Promise<{ sessionId: number }> {
    return this.call('sshOpenHttpSession', { connId, remotePort, token })
  }

  sshClose(connId: number): Promise<{ closed: true }> {
    return this.call('sshClose', { connId })
  }

  async fetch(sessionId: number, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const req = input instanceof Request ? input : null
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url
    const method = (init?.method ?? req?.method ?? 'GET').toUpperCase()
    const redirect = (init?.redirect ?? req?.redirect ?? 'follow') as 'follow' | 'manual' | 'error'
    const signal = init?.signal ?? req?.signal

    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError')
    }

    const mergedHeaders = new Headers(req?.headers)
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => { mergedHeaders.set(key, value) })
    }
    const headers: [string, string][] = []
    mergedHeaders.forEach((value, key) => { headers.push([key, value]) })

    let body: Uint8Array | undefined
    const rawBody = init?.body !== undefined ? init.body : (req && method !== 'GET' && method !== 'HEAD' ? req.body : undefined)
    if (rawBody !== undefined && rawBody !== null) {
      const buf = await new Response(rawBody).arrayBuffer()
      if (buf.byteLength > 0) body = new Uint8Array(buf)
    }

    const fetchId = this.nextFetchId++
    return await new Promise<Response>((resolveResponse, rejectResponse) => {
      const entry: ActiveFetchStream = {
        resolveResponse,
        rejectResponse,
        controller: null,
        headersReceived: false,
        settled: false,
      }
      if (signal) {
        const onAbort = (): void => {
          if (entry.settled) return
          entry.settled = true
          this.fetches.delete(fetchId)
          const err = signal.reason instanceof Error
            ? signal.reason
            : new DOMException('The operation was aborted.', 'AbortError')
          if (!entry.headersReceived) rejectResponse(err)
          else {
            try { entry.controller?.error(err) } catch { /* ignore */ }
          }
          void this.call('httpAbort', { fetchId }).catch(() => {})
        }
        signal.addEventListener('abort', onAbort, { once: true })
        entry.abortCleanup = () => { signal.removeEventListener('abort', onAbort) }
      }
      this.fetches.set(fetchId, entry)

      const transfer: Transferable[] = body ? [body.buffer] : []
      void this.call('httpFetch', {
        fetchId,
        sessionId,
        method,
        url,
        headers,
        body,
        redirect,
      }, transfer).catch((err: unknown) => {
        if (entry.settled) return
        entry.settled = true
        entry.abortCleanup?.()
        this.fetches.delete(fetchId)
        rejectResponse(err instanceof Error ? err : new Error(String(err)))
      })
    })
  }

  createWebSocket(
    sessionId: number,
    url: string,
    protocols?: readonly string[],
    headers?: readonly (readonly [string, string])[],
  ): RemoteConnectionWebSocket {
    const wsId = this.nextWsId++
    let state = WS_CONNECTING
    const listeners: {
      [K in keyof RemoteConnectionWebSocketEventMap]: Set<{
        fn: (event: RemoteConnectionWebSocketEventMap[K]) => void
        once: boolean
      }>
    } = {
      open: new Set(),
      error: new Set(),
      close: new Set(),
      message: new Set(),
    }

    const emitWs = <K extends keyof RemoteConnectionWebSocketEventMap>(
      type: K,
      ev: RemoteConnectionWebSocketEventMap[K],
    ): void => {
      for (const item of [...listeners[type]]) {
        if (item.once) listeners[type].delete(item)
        item.fn(ev)
      }
    }

    this.sockets.set(wsId, {
      onOpen: () => {
        if (state !== WS_CONNECTING) return
        state = WS_OPEN
        emitWs('open', {})
      },
      onMessage: (data) => {
        if (state !== WS_OPEN) return
        emitWs('message', { data })
      },
      onClose: (code, reason) => {
        if (state === WS_CLOSED) return
        state = WS_CLOSED
        emitWs('close', { code, reason })
      },
      onError: () => {
        emitWs('error', {})
      },
    })

    void this.call('wsOpen', { wsId, sessionId, url, protocols, headers }).catch((err: unknown) => {
      if (state === WS_CLOSED) return
      state = WS_CLOSED
      this.sockets.delete(wsId)
      emitWs('error', {})
      emitWs('close', { code: 1006, reason: err instanceof Error ? err.message : String(err) })
    })

    return {
      get readyState() { return state },
      send: (data: string) => {
        if (state !== WS_OPEN) throw new Error('WebSocket is not open')
        void this.call('wsSend', { wsId, data }).catch(() => {})
      },
      close: (code?: number, reason?: string) => {
        if (state === WS_CLOSING || state === WS_CLOSED) return
        state = WS_CLOSING
        void this.call('wsClose', { wsId, code, reason }).catch(() => {})
      },
      addEventListener: <K extends keyof RemoteConnectionWebSocketEventMap>(
        event: K,
        listener: (ev: RemoteConnectionWebSocketEventMap[K]) => void,
        options?: { readonly once?: boolean },
      ) => {
        listeners[event].add({ fn: listener, once: options?.once ?? false })
      },
      removeEventListener: <K extends keyof RemoteConnectionWebSocketEventMap>(
        event: K,
        listener: (ev: RemoteConnectionWebSocketEventMap[K]) => void,
      ) => {
        for (const item of listeners[event]) {
          if (item.fn === listener) {
            listeners[event].delete(item)
            break
          }
        }
      },
    }
  }

  close(): void {
    this.endpoint.terminate?.()
    this.endpoint.close?.()
    for (const p of this.pending.values()) p.reject(new Error('RemoteSshWorkerClient closed'))
    this.pending.clear()
  }
}
