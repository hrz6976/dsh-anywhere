/**
 * Dedicated Tailscale Worker (`dist/dsh-browser/tailscale-worker.js`).
 *
 * Hosts a single Go WASM Tailscale node (`go/ts-wasm`), coordinates multi-tab
 * ownership via `navigator.locks`, persists state in IndexedDB (zero OPFS lock
 * contention with `dsh-host`), and serves multiple attached `MessagePort`
 * clients (Page, local `dsh-host` Worker, and `unkernel` VM Worker).
 */
import {
  resolveDistrosUrl,
  VM_ASSET_CACHE,
  type DistroManifest,
} from '../../shared/protocol.ts'
import {
  TAILSCALE_LOCK_NAME,
  type RemoteHostConfig,
  type RemoteHostSecret,
  type TailscaleAttachPortMessage,
  type TailscaleHostKeyInfo,
  type TailscaleHttpRequestPayload,
  type TailscaleHttpResponseHeaders,
  type TailscaleIpnState,
  type TailscaleNetMap,
  type TailscaleNodeConfig,
  type TailscaleRpcRequest,
  type TailscaleSshConnectOptions,
  type TailscaleSshConnectResult,
  type TailscaleSshExecResult,
  type TailscaleStartOptions,
  type TailscaleStatus,
  type TailscaleWorkerEvent,
  type TailscaleWorkerOutbound,
  type TailscaleWorkerPhase,
} from './protocol.ts'
import { TailscaleStateStore } from './state-store.ts'

interface GoRuntimeConstructor {
  new (): {
    importObject: WebAssembly.Imports
    run(instance: WebAssembly.Instance): Promise<void>
  }
}

interface GoWasmFetchHandle {
  abort(): void
}

interface GoWasmWsHandle {
  send(data: string | Uint8Array): void
  close(code?: number, reason?: string): void
}

interface GoWasmTcpHandle {
  write(data: Uint8Array): number
  end(): void
  destroy(): void
}

interface GoWasmUdpHandle {
  send(data: Uint8Array): void
  close(): void
}

interface GoWasmTSNode {
  start(callbacks: {
    notifyState: (state: TailscaleIpnState) => void
    notifyNetMap: (json: string) => void
    notifyBrowseToURL: (url: string) => void
    notifyPanicRecover: (err: string) => void
    notifyError: (err: string) => void
  }): void
  login(): void
  logout(): Promise<void>
  setPrefs(prefs: { exitNodeId?: string; routeAll?: boolean }): Promise<{ exitNodeId: string; routeAll: boolean }>
  close(): void
  fetch(
    sessionId: number,
    req: { method: string; url: string; headers: readonly (readonly [string, string])[]; body?: Uint8Array; redirect?: string },
    callbacks: {
      onHeaders: (h: TailscaleHttpResponseHeaders) => void
      onChunk: (chunk: Uint8Array) => void
      onDone: () => void
      onError: (err: string) => void
    },
  ): GoWasmFetchHandle
  openWebSocket(
    sessionId: number,
    req: { url: string; protocols?: readonly string[]; headers?: readonly (readonly [string, string])[] },
    callbacks: {
      onOpen: () => void
      onMessage: (data: string | Uint8Array, isBinary: boolean) => void
      onClose: (code: number, reason: string) => void
      onError: (err: string) => void
    },
  ): GoWasmWsHandle
  sshConnect(
    cfg: Record<string, unknown>,
    callbacks: {
      onVerifyHostKey: (info: { host: string; port: number; keyType: string; fingerprint: string }) => Promise<boolean>
      onBanner: (banner: string, checkUrl: string) => void
    },
  ): Promise<TailscaleSshConnectResult>
  sshExec(connId: number, command: string, timeoutMs?: number): Promise<TailscaleSshExecResult>
  sshPing(connId: number, timeoutMs?: number): Promise<boolean>
  sshOpenHttpSession(connId: number, remotePort: number, token?: string): Promise<{ sessionId: number }>
  sshClose(connId: number): void
  lookup(name: string): Promise<string[]>
  dialTcp(
    host: string,
    port: number,
    callbacks: {
      onConnect: () => void
      onData: (data: Uint8Array) => void
      onEnd: () => void
      onDrain: (buffered: number) => void
      onClose: (err: string | null) => void
    },
  ): GoWasmTcpHandle
  dialUdp(
    host: string,
    port: number,
    callbacks: {
      onMessage: (data: Uint8Array) => void
      onClose: (err: string | null) => void
    },
  ): GoWasmUdpHandle
}

const globals = globalThis as unknown as {
  Go?: GoRuntimeConstructor
  __tsWasmCreateNode?: (config: Record<string, unknown>) => GoWasmTSNode | Error
}

const ports = new Set<MessagePort>()
const activeFetches = new Map<number, GoWasmFetchHandle>()
const activeSockets = new Map<number, GoWasmWsHandle>()
const activeTcp = new Map<number, GoWasmTcpHandle>()
const activeUdp = new Map<number, GoWasmUdpHandle>()
const pendingHostKeys = new Map<string, { resolve: (ok: boolean) => void; reject: (err: Error) => void }>()

let storePromise: Promise<TailscaleStateStore> | undefined
let wasmReadyPromise: Promise<void> | undefined
let releaseLock: (() => void) | null = null
let lockAcquired = false
let node: GoWasmTSNode | null = null

let phase: TailscaleWorkerPhase = 'idle'
let ipnState: TailscaleIpnState = 'NoState'
let netMap: TailscaleNetMap | null = null
let authUrl: string | null = null
let lastError: string | null = null
let currentConfig: TailscaleNodeConfig = {}

function getStore(): Promise<TailscaleStateStore> {
  return (storePromise ??= TailscaleStateStore.open().then((s) => {
    currentConfig = s.getConfig()
    return s
  }))
}

function snapshotStatus(): TailscaleStatus {
  return {
    phase,
    ipnState,
    netMap,
    authUrl,
    config: { ...currentConfig },
    error: lastError,
  }
}

function send(port: MessagePort, msg: TailscaleWorkerOutbound, transfer?: Transferable[]): void {
  try {
    if (transfer && transfer.length > 0) port.postMessage(msg, transfer)
    else port.postMessage(msg)
  } catch {
    ports.delete(port)
  }
}

function broadcast(evt: TailscaleWorkerEvent): void {
  for (const port of ports) send(port, evt)
}

function broadcastStatus(): void {
  broadcast({ kind: 'evt', event: 'status', status: snapshotStatus() })
}

async function acquireSingleOwnerLock(): Promise<boolean> {
  if (lockAcquired) return true
  const locks = (navigator as { locks?: LockManager }).locks
  if (!locks?.request) {
    lockAcquired = true
    return true
  }
  return await new Promise<boolean>((resolve) => {
    void locks.request(TAILSCALE_LOCK_NAME, { ifAvailable: true }, (lock) => {
      if (lock === null) {
        resolve(false)
        return
      }
      lockAcquired = true
      resolve(true)
      return new Promise<void>((release) => {
        releaseLock = () => {
          releaseLock = null
          lockAcquired = false
          release()
        }
      })
    }).catch(() => {
      lockAcquired = true
      resolve(true)
    })
  })
}

async function fetchCachedText(url: string): Promise<string> {
  if (typeof caches !== 'undefined') {
    const cache = await caches.open(VM_ASSET_CACHE)
    const cached = await cache.match(url)
    if (cached?.ok) return await cached.text()
    const res = await fetch(url)
    if (!res.ok) throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`)
    await cache.put(url, res.clone()).catch(() => {})
    return await res.text()
  }
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`)
  return await res.text()
}

async function fetchCachedBytesWithProgress(url: string, expectedBytes: number): Promise<ArrayBuffer> {
  if (typeof caches !== 'undefined') {
    const cache = await caches.open(VM_ASSET_CACHE)
    const cached = await cache.match(url)
    if (cached?.ok) {
      const buf = await cached.arrayBuffer()
      broadcast({ kind: 'evt', event: 'wasmProgress', loaded: buf.byteLength, total: buf.byteLength })
      return buf
    }
    const res = await fetch(url)
    if (!res.ok) throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`)
    const buf = await readWithProgress(res, expectedBytes)
    await cache.put(url, new Response(buf.slice(0), {
      headers: { 'content-type': 'application/wasm' },
    })).catch(() => {})
    return buf
  }
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`)
  return await readWithProgress(res, expectedBytes)
}

async function readWithProgress(res: Response, expectedBytes: number): Promise<ArrayBuffer> {
  const total = Number(res.headers.get('content-length') || expectedBytes || 0)
  if (!res.body) {
    const buf = await res.arrayBuffer()
    broadcast({ kind: 'evt', event: 'wasmProgress', loaded: buf.byteLength, total: buf.byteLength })
    return buf
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let loaded = 0
  let lastEmit = -Infinity
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    loaded += value.byteLength
    const now = performance.now()
    if (now - lastEmit >= 100) {
      broadcast({ kind: 'evt', event: 'wasmProgress', loaded, total: total || loaded })
      lastEmit = now
    }
  }
  broadcast({ kind: 'evt', event: 'wasmProgress', loaded, total: total || loaded })
  const out = new Uint8Array(loaded)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out.buffer
}

async function loadDistroManifest(): Promise<DistroManifest> {
  const manifestUrl = new URL('../vm/distro-manifest.json', self.location.href)
  const res = await fetch(manifestUrl)
  if (!res.ok) throw new Error(`Failed to fetch distro-manifest.json: HTTP ${res.status}`)
  return await res.json() as DistroManifest
}

async function ensureWasmRuntimeLoaded(): Promise<void> {
  if (typeof globals.__tsWasmCreateNode === 'function') return
  wasmReadyPromise ??= (async () => {
    phase = 'loading-wasm'
    lastError = null
    broadcastStatus()

    const manifest = await loadDistroManifest()
    if (!manifest.tailscale) {
      throw new Error('distro-manifest.json is missing Tailscale WASM asset entries')
    }
    const wasmExecUrl = resolveDistrosUrl(manifest.tailscale.wasmExecJs, self.location.href, manifest.distrosBase ?? '')
    const wasmUrl = resolveDistrosUrl(manifest.tailscale.wasm, self.location.href, manifest.distrosBase ?? '')

    const [wasmExecSource, wasmBuffer] = await Promise.all([
      fetchCachedText(wasmExecUrl),
      fetchCachedBytesWithProgress(wasmUrl, manifest.tailscale.wasmBytes),
    ])

    if (typeof globals.Go !== 'function') {
      // Execute Go's `"use strict"; (() => { ... globalThis.Go = ... })()` in ESM Worker scope.
      new Function(wasmExecSource)()
    }
    if (typeof globals.Go !== 'function') {
      throw new Error('wasm_exec.js did not install globalThis.Go')
    }
    const go = new globals.Go()
    const { instance } = await WebAssembly.instantiate(wasmBuffer, go.importObject)
    void go.run(instance).catch((err: unknown) => {
      phase = 'error'
      lastError = err instanceof Error ? err.message : String(err)
      broadcastStatus()
    })
    if (typeof globals.__tsWasmCreateNode !== 'function') {
      throw new Error('ts-wasm.wasm did not install globalThis.__tsWasmCreateNode')
    }
  })().catch((err: unknown) => {
    wasmReadyPromise = undefined
    phase = 'error'
    lastError = err instanceof Error ? err.message : String(err)
    broadcastStatus()
    throw err
  })
  await wasmReadyPromise
}

async function startNode(options?: TailscaleStartOptions): Promise<TailscaleStatus> {
  const store = await getStore()
  const { authKey = '', ...overrides } = options ?? {}
  if (options !== undefined) {
    currentConfig = await store.setConfig(overrides)
  } else {
    currentConfig = store.getConfig()
  }

  if (node !== null) return snapshotStatus()

  const gotLock = await acquireSingleOwnerLock()
  if (!gotLock) {
    phase = 'locked-by-other-tab'
    lastError = 'Tailscale is already active in another browser tab.'
    broadcastStatus()
    return snapshotStatus()
  }

  await ensureWasmRuntimeLoaded()

  const created = globals.__tsWasmCreateNode!({
    stateStorage: store.asGoStateStorage(),
    controlURL: currentConfig.controlURL ?? '',
    authKey,
    hostname: currentConfig.hostname || 'dsh-browser',
    ephemeral: currentConfig.ephemeral ?? false,
  })
  if (created instanceof Error) {
    phase = 'error'
    lastError = created.message
    broadcastStatus()
    throw created
  }

  node = created
  phase = 'running'
  lastError = null
  broadcastStatus()

  let autoLoginTriggered = false
  created.start({
    notifyState: (state) => {
      ipnState = state
      if (state === 'Running') authUrl = null
      broadcast({ kind: 'evt', event: 'state', state })
      broadcastStatus()
      // Match tsconnect: on fresh state with an authKey, NeedsLogin requires StartLoginInteractive.
      if (state === 'NeedsLogin' && authKey && !autoLoginTriggered) {
        autoLoginTriggered = true
        created.login()
      }
      // Restore configured Exit Node once running.
      if (state === 'Running' && currentConfig.exitNodeId) {
        void created.setPrefs({
          exitNodeId: currentConfig.exitNodeId,
          routeAll: currentConfig.routeAll ?? true,
        }).catch(() => {})
      }
    },
    notifyNetMap: (raw) => {
      try {
        netMap = JSON.parse(raw) as TailscaleNetMap
        broadcast({ kind: 'evt', event: 'netmap', netMap })
        broadcastStatus()
      } catch {
        // Ignore malformed snapshot.
      }
    },
    notifyBrowseToURL: (url) => {
      authUrl = url
      broadcast({ kind: 'evt', event: 'authUrl', url })
      broadcastStatus()
    },
    notifyPanicRecover: (err) => {
      lastError = `Tailscale panic recovered: ${err}`
      broadcastStatus()
    },
    notifyError: (err) => {
      lastError = err
      broadcastStatus()
    },
  })

  return snapshotStatus()
}

function requireNode(): GoWasmTSNode {
  if (node === null) throw new Error('Tailscale node is not started')
  return node
}

function abortAllActiveStreams(): void {
  for (const h of activeFetches.values()) h.abort()
  activeFetches.clear()
  for (const h of activeSockets.values()) h.close(1001, 'reset')
  activeSockets.clear()
  for (const h of activeTcp.values()) h.destroy()
  activeTcp.clear()
  for (const h of activeUdp.values()) h.close()
  activeUdp.clear()
  for (const p of pendingHostKeys.values()) p.reject(new Error('Tailscale worker reset'))
  pendingHostKeys.clear()
}

async function handleRequest(port: MessagePort, req: TailscaleRpcRequest): Promise<unknown> {
  const store = await getStore()
  switch (req.op) {
    case 'createPort': {
      // A fresh client port for another worker (e.g. each unkernel VM boot).
      const channel = new MessageChannel()
      attachPort(channel.port2)
      return channel.port1
    }

    case 'getStatus':
      return snapshotStatus()

    case 'start':
      return await startNode(req.payload as TailscaleStartOptions | undefined)

    case 'login':
      requireNode().login()
      return { ok: true }

    case 'logout': {
      if (node !== null) {
        await node.logout()
      }
      authUrl = null
      netMap = null
      broadcastStatus()
      return { ok: true }
    }

    case 'setConfig': {
      const patch = (req.payload ?? {}) as Partial<TailscaleNodeConfig>
      currentConfig = await store.setConfig(patch)
      broadcastStatus()
      return snapshotStatus()
    }

    case 'setPrefs': {
      const p = (req.payload ?? {}) as {
        exitNodeId?: string
        routeAll?: boolean
        routeBrowserFetchThroughExitNode?: boolean
      }
      const configPatch: Partial<TailscaleNodeConfig> = {
        ...(p.exitNodeId !== undefined ? { exitNodeId: p.exitNodeId } : {}),
        ...(p.routeAll !== undefined ? { routeAll: p.routeAll } : {}),
        ...(p.routeBrowserFetchThroughExitNode !== undefined
          ? { routeBrowserFetchThroughExitNode: p.routeBrowserFetchThroughExitNode }
          : {}),
      }
      currentConfig = await store.setConfig(configPatch)
      if (node !== null && (p.exitNodeId !== undefined || p.routeAll !== undefined)) {
        await node.setPrefs({
          ...(p.exitNodeId !== undefined ? { exitNodeId: p.exitNodeId } : {}),
          ...(p.routeAll !== undefined ? { routeAll: p.routeAll } : {}),
        })
      }
      broadcastStatus()
      return snapshotStatus()
    }

    case 'flush':
      await store.flush()
      return { flushed: true }

    case 'resetState': {
      abortAllActiveStreams()
      if (node !== null) {
        try { await node.logout() } catch { /* best-effort logout */ }
        node.close()
        node = null
      }
      await store.clearAll()
      currentConfig = {}
      ipnState = 'NoState'
      netMap = null
      authUrl = null
      lastError = null
      phase = 'idle'
      releaseLock?.()
      broadcastStatus()
      return { reset: true }
    }

    case 'listHosts':
      return store.listHosts()

    case 'saveHost':
      return await store.saveHost(req.payload as RemoteHostConfig)

    case 'deleteHost':
      await store.deleteHost((req.payload as { hostId: string }).hostId)
      return { deleted: true }

    case 'setHostPin': {
      const { hostId, keyType, fingerprint } = req.payload as { hostId: string; keyType: string; fingerprint: string }
      return await store.setHostPin(hostId, keyType, fingerprint)
    }

    case 'setHostSecret': {
      const { hostId, secret, persist } = req.payload as {
        hostId: string
        secret: RemoteHostSecret | null
        persist?: boolean
      }
      await store.setHostSecret(hostId, secret, persist ?? false)
      return { saved: true }
    }

    case 'getHostSecret': {
      const { hostId } = req.payload as { hostId: string }
      return store.getHostSecret(hostId)
    }

    case 'sshConnect': {
      const opts = req.payload as TailscaleSshConnectOptions
      const ts = requireNode()
      const storedSecret = opts.hostId ? store.getHostSecret(opts.hostId) : null
      const storedHost = opts.hostId ? store.getHost(opts.hostId) : null
      const expectedFingerprint = opts.expectedFingerprint ?? storedHost?.hostKeyFingerprint ?? ''

      const result = await ts.sshConnect(
        {
          host: opts.host,
          port: opts.port ?? 22,
          username: opts.username,
          authMethod: opts.authMethod,
          password: opts.password ?? storedSecret?.password ?? '',
          privateKeyPem: opts.privateKeyPem ?? storedSecret?.privateKeyPem ?? '',
          passphrase: opts.passphrase ?? storedSecret?.passphrase ?? '',
          expectedFingerprint,
          connectTimeoutMs: opts.connectTimeoutMs ?? 20_000,
          checkModeTimeoutMs: opts.checkModeTimeoutMs ?? 300_000,
        },
        {
          onVerifyHostKey: (info) => new Promise<boolean>((resolve, reject) => {
            const requestId = `hk-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
            pendingHostKeys.set(requestId, { resolve, reject })
            const payload: TailscaleHostKeyInfo = { requestId, ...info }
            broadcast({ kind: 'evt', event: 'hostKeyVerify', info: payload })
          }),
          onBanner: (banner, checkUrl) => {
            if (checkUrl) {
              broadcast({ kind: 'evt', event: 'sshCheckUrl', host: opts.host, banner, url: checkUrl })
            }
          },
        },
      )

      if (opts.hostId && result.hostKeyFingerprint) {
        await store.setHostPin(opts.hostId, result.hostKeyType, result.hostKeyFingerprint)
      }
      return result
    }

    case 'sshRespondHostKey': {
      const { requestId, accepted } = req.payload as { requestId: string; accepted: boolean }
      const pending = pendingHostKeys.get(requestId)
      if (pending !== undefined) {
        pendingHostKeys.delete(requestId)
        pending.resolve(accepted)
      }
      return { ok: true }
    }

    case 'sshExec': {
      const { connId, command, timeoutMs } = req.payload as { connId: number; command: string; timeoutMs?: number }
      return await requireNode().sshExec(connId, command, timeoutMs)
    }

    case 'sshPing': {
      const { connId, timeoutMs } = req.payload as { connId: number; timeoutMs?: number }
      return await requireNode().sshPing(connId, timeoutMs)
    }

    case 'sshOpenHttpSession': {
      const { connId, remotePort, token } = req.payload as { connId: number; remotePort: number; token?: string }
      return await requireNode().sshOpenHttpSession(connId, remotePort, token ?? '')
    }

    case 'sshClose': {
      const { connId } = req.payload as { connId: number }
      requireNode().sshClose(connId)
      return { closed: true }
    }

    case 'httpFetch': {
      const p = req.payload as TailscaleHttpRequestPayload
      const handle = requireNode().fetch(
        p.sessionId,
        {
          method: p.method,
          url: p.url,
          headers: p.headers,
          body: p.body,
          redirect: p.redirect,
        },
        {
          onHeaders: (headers) => {
            send(port, { kind: 'evt', event: 'httpHeaders', fetchId: p.fetchId, headers })
          },
          onChunk: (chunk) => {
            const copy = new Uint8Array(chunk)
            send(port, { kind: 'evt', event: 'httpChunk', fetchId: p.fetchId, chunk: copy }, [copy.buffer])
          },
          onDone: () => {
            activeFetches.delete(p.fetchId)
            send(port, { kind: 'evt', event: 'httpDone', fetchId: p.fetchId })
          },
          onError: (error) => {
            activeFetches.delete(p.fetchId)
            send(port, { kind: 'evt', event: 'httpError', fetchId: p.fetchId, error })
          },
        },
      )
      activeFetches.set(p.fetchId, handle)
      return { started: true }
    }

    case 'httpAbort': {
      const { fetchId } = req.payload as { fetchId: number }
      const h = activeFetches.get(fetchId)
      if (h !== undefined) {
        activeFetches.delete(fetchId)
        h.abort()
      }
      return { aborted: true }
    }

    case 'wsOpen': {
      const { wsId, sessionId, url, protocols, headers } = req.payload as {
        wsId: number
        sessionId: number
        url: string
        protocols?: readonly string[]
        headers?: readonly (readonly [string, string])[]
      }
      const handle = requireNode().openWebSocket(
        sessionId,
        { url, protocols, headers },
        {
          onOpen: () => { send(port, { kind: 'evt', event: 'wsOpen', wsId }) },
          onMessage: (data, isBinary) => {
            if (isBinary && data instanceof Uint8Array) {
              const copy = new Uint8Array(data)
              send(port, { kind: 'evt', event: 'wsMessage', wsId, data: copy, isBinary: true }, [copy.buffer])
            } else {
              send(port, { kind: 'evt', event: 'wsMessage', wsId, data: String(data), isBinary: false })
            }
          },
          onClose: (code, reason) => {
            activeSockets.delete(wsId)
            send(port, { kind: 'evt', event: 'wsClose', wsId, code, reason })
          },
          onError: (error) => {
            send(port, { kind: 'evt', event: 'wsError', wsId, error })
          },
        },
      )
      activeSockets.set(wsId, handle)
      return { opened: true }
    }

    case 'wsSend': {
      const { wsId, data } = req.payload as { wsId: number; data: string | Uint8Array }
      activeSockets.get(wsId)?.send(data)
      return { sent: true }
    }

    case 'wsClose': {
      const { wsId, code, reason } = req.payload as { wsId: number; code?: number; reason?: string }
      const h = activeSockets.get(wsId)
      if (h !== undefined) {
        activeSockets.delete(wsId)
        h.close(code, reason)
      }
      return { closed: true }
    }

    case 'netLookup': {
      const { name } = req.payload as { name: string }
      return await requireNode().lookup(name)
    }

    case 'netTcpOpen': {
      const { streamId, host, port: dstPort } = req.payload as { streamId: number; host: string; port: number }
      const handle = requireNode().dialTcp(host, dstPort, {
        onConnect: () => { send(port, { kind: 'evt', event: 'tcpConnect', streamId }) },
        onData: (data) => {
          const copy = new Uint8Array(data)
          send(port, { kind: 'evt', event: 'tcpData', streamId, data: copy }, [copy.buffer])
        },
        onEnd: () => { send(port, { kind: 'evt', event: 'tcpEnd', streamId }) },
        onDrain: (buffered) => { send(port, { kind: 'evt', event: 'tcpDrain', streamId, buffered }) },
        onClose: (error) => {
          activeTcp.delete(streamId)
          send(port, { kind: 'evt', event: 'tcpClose', streamId, error })
        },
      })
      activeTcp.set(streamId, handle)
      return { opened: true }
    }

    case 'netTcpWrite': {
      const { streamId, data } = req.payload as { streamId: number; data: Uint8Array }
      return { buffered: activeTcp.get(streamId)?.write(data) ?? 0 }
    }

    case 'netTcpEnd': {
      const { streamId } = req.payload as { streamId: number }
      activeTcp.get(streamId)?.end()
      return { ok: true }
    }

    case 'netTcpDestroy': {
      const { streamId } = req.payload as { streamId: number }
      const h = activeTcp.get(streamId)
      if (h !== undefined) {
        activeTcp.delete(streamId)
        h.destroy()
      }
      return { ok: true }
    }

    case 'netUdpOpen': {
      const { flowId, host, port: dstPort } = req.payload as { flowId: number; host: string; port: number }
      const handle = requireNode().dialUdp(host, dstPort, {
        onMessage: (data) => {
          const copy = new Uint8Array(data)
          send(port, { kind: 'evt', event: 'udpMessage', flowId, data: copy }, [copy.buffer])
        },
        onClose: (error) => {
          activeUdp.delete(flowId)
          send(port, { kind: 'evt', event: 'udpClose', flowId, error })
        },
      })
      activeUdp.set(flowId, handle)
      return { opened: true }
    }

    case 'netUdpSend': {
      const { flowId, data } = req.payload as { flowId: number; data: Uint8Array }
      activeUdp.get(flowId)?.send(data)
      return { ok: true }
    }

    case 'netUdpClose': {
      const { flowId } = req.payload as { flowId: number }
      const h = activeUdp.get(flowId)
      if (h !== undefined) {
        activeUdp.delete(flowId)
        h.close()
      }
      return { ok: true }
    }

    default:
      throw new Error(`tailscale-worker: unknown op "${req.op}"`)
  }
}

function attachPort(port: MessagePort): void {
  ports.add(port)
  port.addEventListener('message', (event: MessageEvent<TailscaleRpcRequest>) => {
    const req = event.data
    if (req?.kind !== 'req' || typeof req.id !== 'number') return
    handleRequest(port, req).then(
      (result) => {
        send(port, { kind: 'res', id: req.id, ok: true, result }, result instanceof MessagePort ? [result] : undefined)
      },
      (error: unknown) => {
        send(port, {
          kind: 'res',
          id: req.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      },
    )
  })
  port.start()
  void getStore().then(() => {
    send(port, { kind: 'evt', event: 'status', status: snapshotStatus() })
  })
}

function isAttachPortMessage(data: unknown): data is TailscaleAttachPortMessage {
  return data !== null && typeof data === 'object'
    && (data as Partial<TailscaleAttachPortMessage>).t === 'tailscale-attach-port'
    && (data as Partial<TailscaleAttachPortMessage>).port instanceof MessagePort
}

self.addEventListener('message', (event: MessageEvent) => {
  if (isAttachPortMessage(event.data)) {
    attachPort(event.data.port)
  }
})
