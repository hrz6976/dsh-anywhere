/**
 * Typed client for communicating with the Dedicated Tailscale Worker over a
 * `MessagePort`. Usable from the browser Page (Remote Mode + Settings UI),
 * the local `dsh-host` Worker (Host `fetch()`), and unit tests.
 */
import type {
  RemoteHostConfig,
  RemoteHostSecret,
  TailscaleAttachPortMessage,
  TailscaleHttpResponseHeaders,
  TailscaleNodeConfig,
  TailscaleRpcRequest,
  TailscaleSshConnectOptions,
  TailscaleSshConnectResult,
  TailscaleSshExecResult,
  TailscaleStartOptions,
  TailscaleStatus,
  TailscaleWorkerEvent,
  TailscaleWorkerOutbound,
} from './protocol.ts'

/** Minimal WebSocket shape consumed by upstream `@deepseek-ai/dsh-client-connection`. */
export interface TailscaleConnectionWebSocketEventMap {
  readonly open: object
  readonly error: object
  readonly close: { readonly code?: number; readonly reason?: string }
  readonly message: { readonly data: unknown }
}

export interface TailscaleConnectionWebSocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener<K extends keyof TailscaleConnectionWebSocketEventMap>(
    event: K,
    listener: (event: TailscaleConnectionWebSocketEventMap[K]) => void,
    options?: { readonly once?: boolean },
  ): void
  removeEventListener<K extends keyof TailscaleConnectionWebSocketEventMap>(
    event: K,
    listener: (event: TailscaleConnectionWebSocketEventMap[K]) => void,
  ): void
}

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

export interface TcpClientCallbacks {
  onConnect(): void
  onData(data: Uint8Array): void
  onEnd(): void
  onDrain(buffered: number): void
  onClose(error: Error | null): void
}

export interface TcpClientHandle {
  write(data: Uint8Array): void
  end(): void
  destroy(): void
}

export interface UdpClientCallbacks {
  onMessage(data: Uint8Array): void
  onClose(error: Error | null): void
}

export interface UdpClientHandle {
  send(data: Uint8Array): void
  close(): void
}

const WS_CONNECTING = 0
const WS_OPEN = 1
const WS_CLOSING = 2
const WS_CLOSED = 3

/** Attach a fresh `MessagePort` to a Tailscale Dedicated Worker and return the client. */
export function attachToTailscaleWorker(worker: Worker): TailscaleWorkerClient {
  const { port1, port2 } = new MessageChannel()
  const msg: TailscaleAttachPortMessage = { t: 'tailscale-attach-port', port: port2 }
  worker.postMessage(msg, [port2])
  return new TailscaleWorkerClient(port1)
}

/** Create a transferable `MessagePort` already attached to a Tailscale Worker for another Worker. */
export function createAttachedTailscalePort(worker: Worker): MessagePort {
  const { port1, port2 } = new MessageChannel()
  const msg: TailscaleAttachPortMessage = { t: 'tailscale-attach-port', port: port2 }
  worker.postMessage(msg, [port2])
  return port1
}

export class TailscaleWorkerClient {
  private readonly port: MessagePort
  private nextRpcId = 1
  private nextFetchId = 1
  private nextWsId = 1
  private nextTcpId = 1
  private nextUdpId = 1

  private readonly pending = new Map<number, PendingRpc>()
  private readonly fetches = new Map<number, ActiveFetchStream>()
  private readonly sockets = new Map<number, ActiveWsBridge>()
  private readonly tcpStreams = new Map<number, TcpClientCallbacks>()
  private readonly udpFlows = new Map<number, UdpClientCallbacks>()
  private readonly listeners = new Set<(evt: TailscaleWorkerEvent) => void>()

  private lastStatus: TailscaleStatus | null = null

  constructor(port: MessagePort) {
    this.port = port
    this.port.addEventListener('message', (event: MessageEvent<TailscaleWorkerOutbound>) => {
      this.handleMessage(event.data)
    })
    this.port.start()
  }

  get status(): TailscaleStatus | null {
    return this.lastStatus
  }

  onEvent(listener: (evt: TailscaleWorkerEvent) => void): () => void {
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
      const req: TailscaleRpcRequest = { kind: 'req', id, op, payload }
      if (transfer && transfer.length > 0) this.port.postMessage(req, transfer)
      else this.port.postMessage(req)
    })
  }

  private handleMessage(msg: TailscaleWorkerOutbound): void {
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
      case 'status':
        this.lastStatus = msg.status
        break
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
      case 'tcpConnect':
        this.tcpStreams.get(msg.streamId)?.onConnect()
        return
      case 'tcpData':
        this.tcpStreams.get(msg.streamId)?.onData(msg.data)
        return
      case 'tcpEnd':
        this.tcpStreams.get(msg.streamId)?.onEnd()
        return
      case 'tcpDrain':
        this.tcpStreams.get(msg.streamId)?.onDrain(msg.buffered)
        return
      case 'tcpClose': {
        const cb = this.tcpStreams.get(msg.streamId)
        this.tcpStreams.delete(msg.streamId)
        cb?.onClose(msg.error !== null ? new Error(msg.error) : null)
        return
      }
      case 'udpMessage':
        this.udpFlows.get(msg.flowId)?.onMessage(msg.data)
        return
      case 'udpClose': {
        const cb = this.udpFlows.get(msg.flowId)
        this.udpFlows.delete(msg.flowId)
        cb?.onClose(msg.error !== null ? new Error(msg.error) : null)
        return
      }
    }

    for (const listener of this.listeners) listener(msg)
  }

  private handleHttpHeaders(fetchId: number, info: TailscaleHttpResponseHeaders): void {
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

  // ── Lifecycle & Config ───────────────────────────────────────────────────

  getStatus(): Promise<TailscaleStatus> {
    return this.call<TailscaleStatus>('getStatus').then((s) => {
      this.lastStatus = s
      return s
    })
  }

  start(config?: TailscaleStartOptions): Promise<TailscaleStatus> {
    return this.call<TailscaleStatus>('start', config).then((s) => {
      this.lastStatus = s
      return s
    })
  }

  login(): Promise<{ ok: true }> {
    return this.call('login')
  }

  logout(): Promise<{ ok: true }> {
    return this.call('logout')
  }

  setConfig(patch: Partial<TailscaleNodeConfig>): Promise<TailscaleStatus> {
    return this.call<TailscaleStatus>('setConfig', patch).then((s) => {
      this.lastStatus = s
      return s
    })
  }

  setPrefs(prefs: {
    exitNodeId?: string
    routeAll?: boolean
    routeBrowserFetchThroughExitNode?: boolean
  }): Promise<TailscaleStatus> {
    return this.call<TailscaleStatus>('setPrefs', prefs).then((s) => {
      this.lastStatus = s
      return s
    })
  }

  /** A new port attached to the same Tailscale node, transferable to another worker. */
  createPort(): Promise<MessagePort> {
    return this.call('createPort')
  }

  flush(): Promise<{ flushed: true }> {
    return this.call('flush')
  }

  resetState(): Promise<{ reset: true }> {
    return this.call('resetState')
  }

  // ── Remote Host Registry ─────────────────────────────────────────────────

  listHosts(): Promise<RemoteHostConfig[]> {
    return this.call('listHosts')
  }

  saveHost(host: RemoteHostConfig): Promise<RemoteHostConfig> {
    return this.call('saveHost', host)
  }

  deleteHost(hostId: string): Promise<{ deleted: true }> {
    return this.call('deleteHost', { hostId })
  }

  setHostPin(hostId: string, keyType: string, fingerprint: string): Promise<RemoteHostConfig | null> {
    return this.call('setHostPin', { hostId, keyType, fingerprint })
  }

  setHostSecret(hostId: string, secret: RemoteHostSecret | null, persist = false): Promise<{ saved: true }> {
    return this.call('setHostSecret', { hostId, secret, persist })
  }

  getHostSecret(hostId: string): Promise<RemoteHostSecret | null> {
    return this.call('getHostSecret', { hostId })
  }

  // ── SSH Operations ───────────────────────────────────────────────────────

  sshConnect(opts: TailscaleSshConnectOptions): Promise<TailscaleSshConnectResult> {
    return this.call('sshConnect', opts)
  }

  sshRespondHostKey(requestId: string, accepted: boolean): Promise<{ ok: true }> {
    return this.call('sshRespondHostKey', { requestId, accepted })
  }

  sshExec(connId: number, command: string, timeoutMs?: number): Promise<TailscaleSshExecResult> {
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

  // ── HTTP & WebSocket (Direct Tailscale sessionId=0 or SSH sessionId>0) ───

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

  /**
   * Create a `ConnectionWebSocket`-compatible client socket backed by Go WASM's
   * `gorilla/websocket` over `sessionId`.
   */
  createWebSocket(
    sessionId: number,
    url: string,
    protocols?: readonly string[],
    headers?: readonly (readonly [string, string])[],
  ): TailscaleConnectionWebSocket {
    const wsId = this.nextWsId++
    let state = WS_CONNECTING
    const listeners: {
      [K in keyof TailscaleConnectionWebSocketEventMap]: Set<{
        fn: (event: TailscaleConnectionWebSocketEventMap[K]) => void
        once: boolean
      }>
    } = {
      open: new Set(),
      error: new Set(),
      close: new Set(),
      message: new Set(),
    }

    const emit = <K extends keyof TailscaleConnectionWebSocketEventMap>(
      type: K,
      ev: TailscaleConnectionWebSocketEventMap[K],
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
        emit('open', {})
      },
      onMessage: (data) => {
        if (state !== WS_OPEN) return
        emit('message', { data })
      },
      onClose: (code, reason) => {
        if (state === WS_CLOSED) return
        state = WS_CLOSED
        emit('close', { code, reason })
      },
      onError: () => {
        emit('error', {})
      },
    })

    void this.call('wsOpen', { wsId, sessionId, url, protocols, headers }).catch((err: unknown) => {
      if (state === WS_CLOSED) return
      state = WS_CLOSED
      this.sockets.delete(wsId)
      emit('error', {})
      emit('close', { code: 1006, reason: err instanceof Error ? err.message : String(err) })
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
      addEventListener: <K extends keyof TailscaleConnectionWebSocketEventMap>(
        event: K,
        listener: (ev: TailscaleConnectionWebSocketEventMap[K]) => void,
        options?: { readonly once?: boolean },
      ) => {
        listeners[event].add({ fn: listener, once: options?.once ?? false })
      },
      removeEventListener: <K extends keyof TailscaleConnectionWebSocketEventMap>(
        event: K,
        listener: (ev: TailscaleConnectionWebSocketEventMap[K]) => void,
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

  // ── Raw TCP / UDP / DNS (for unkernel VM NetBackend) ─────────────────────

  netLookup(name: string): Promise<string[]> {
    return this.call('netLookup', { name })
  }

  netDialTcp(host: string, port: number, callbacks: TcpClientCallbacks): TcpClientHandle {
    const streamId = this.nextTcpId++
    this.tcpStreams.set(streamId, callbacks)
    void this.call('netTcpOpen', { streamId, host, port }).catch((err: unknown) => {
      const cb = this.tcpStreams.get(streamId)
      this.tcpStreams.delete(streamId)
      cb?.onClose(err instanceof Error ? err : new Error(String(err)))
    })
    return {
      write: (data: Uint8Array) => {
        const copy = new Uint8Array(data)
        void this.call('netTcpWrite', { streamId, data: copy }, [copy.buffer]).catch(() => {})
      },
      end: () => { void this.call('netTcpEnd', { streamId }).catch(() => {}) },
      destroy: () => {
        this.tcpStreams.delete(streamId)
        void this.call('netTcpDestroy', { streamId }).catch(() => {})
      },
    }
  }

  netDialUdp(host: string, port: number, callbacks: UdpClientCallbacks): UdpClientHandle {
    const flowId = this.nextUdpId++
    this.udpFlows.set(flowId, callbacks)
    void this.call('netUdpOpen', { flowId, host, port }).catch((err: unknown) => {
      const cb = this.udpFlows.get(flowId)
      this.udpFlows.delete(flowId)
      cb?.onClose(err instanceof Error ? err : new Error(String(err)))
    })
    return {
      send: (data: Uint8Array) => {
        const copy = new Uint8Array(data)
        void this.call('netUdpSend', { flowId, data: copy }, [copy.buffer]).catch(() => {})
      },
      close: () => {
        this.udpFlows.delete(flowId)
        void this.call('netUdpClose', { flowId }).catch(() => {})
      },
    }
  }

  close(): void {
    this.port.close()
    for (const p of this.pending.values()) p.reject(new Error('TailscaleWorkerClient closed'))
    this.pending.clear()
  }
}
