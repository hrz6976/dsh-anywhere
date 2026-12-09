/**
 * Dedicated Tailscale Worker (`dist/dsh-browser/tailscale-worker.js`).
 *
 * Hosts a single Go WASM Tailscale node (`go/ts-wasm`, compressed as
 * `ts-wasm.<hash>.wasm.gz`), coordinates multi-tab ownership via `navigator.locks`,
 * persists node state in IndexedDB, and serves multiple attached `MessagePort`
 * clients (Page, local `dsh-host` Worker, `unkernel` VM Worker, and Remote SSH Worker).
 */
import {
  resolveDistrosUrl,
  type DistroManifest,
} from '../../shared/protocol.ts'
import { loadGoWasm } from '../go-wasm.ts'
import {
  TAILSCALE_LOCK_NAME,
  type RemoteHostConfig,
  type RemoteHostSecret,
  type TailscaleAttachPortMessage,
  type TailscaleHttpRequestPayload,
  type TailscaleHttpResponseHeaders,
  type TailscaleIpnState,
  type TailscaleNetMap,
  type TailscaleNodeConfig,
  type TailscaleRpcRequest,
  type TailscaleStartOptions,
  type TailscaleStatus,
  type TailscaleWorkerEvent,
  type TailscaleWorkerOutbound,
  type TailscaleWorkerPhase,
} from './protocol.ts'
import { TailscaleStateStore } from './state-store.ts'

interface GoWasmFetchHandle {
  abort(): void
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
    req: { method: string; url: string; headers: readonly (readonly [string, string])[]; body?: Uint8Array; redirect?: string },
    callbacks: {
      onHeaders: (h: TailscaleHttpResponseHeaders) => void
      onChunk: (chunk: Uint8Array) => void
      onDone: () => void
      onError: (err: string) => void
    },
  ): GoWasmFetchHandle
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
  __tsWasmCreateNode?: (config: Record<string, unknown>) => GoWasmTSNode | Error
}

const ports = new Set<MessagePort>()
const activeFetches = new Map<number, GoWasmFetchHandle>()
const activeTcp = new Map<number, GoWasmTcpHandle>()
const activeUdp = new Map<number, GoWasmUdpHandle>()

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

async function loadDistroManifest(): Promise<DistroManifest> {
  const manifestUrl = new URL('../vm/distro-manifest.json', self.location.href)
  const res = await fetch(manifestUrl)
  if (!res.ok) throw new Error(`Failed to fetch distro-manifest.json: HTTP ${String(res.status)}`)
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
      throw new Error('distro-manifest.json is missing Tailscale WASM asset entry')
    }
    const wasmUrl = resolveDistrosUrl(manifest.tailscale.wasm, self.location.href, manifest.distrosBase ?? '')
    await loadGoWasm({
      url: wasmUrl,
      expectedBytes: manifest.tailscale.wasmBytes,
      onProgress: (loaded, total) => {
        broadcast({ kind: 'evt', event: 'wasmProgress', loaded, total })
      },
      onExitError: (err) => {
        phase = 'error'
        lastError = err instanceof Error ? err.message : String(err)
        broadcastStatus()
      },
    })
    if (typeof globals.__tsWasmCreateNode !== 'function') {
      throw new Error('ts-wasm did not install globalThis.__tsWasmCreateNode')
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
  for (const h of activeTcp.values()) h.destroy()
  activeTcp.clear()
  for (const h of activeUdp.values()) h.close()
  activeUdp.clear()
}

async function handleRequest(port: MessagePort, req: TailscaleRpcRequest): Promise<unknown> {
  const store = await getStore()
  switch (req.op) {
    case 'createPort': {
      // A fresh client port for another worker (e.g. unkernel VM or remote SSH worker).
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

    case 'httpFetch': {
      const p = req.payload as TailscaleHttpRequestPayload
      const handle = requireNode().fetch(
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
      throw new Error(`Unknown tailscale-worker op: ${req.op}`)
  }
}

function attachPort(port: MessagePort): void {
  ports.add(port)
  port.addEventListener('message', (event: MessageEvent<TailscaleRpcRequest>) => {
    const data = event.data
    if (!data || typeof data !== 'object' || data.kind !== 'req') return
    void handleRequest(port, data).then(
      (result) => {
        const transfer = result instanceof MessagePort ? [result] : undefined
        send(port, { kind: 'res', id: data.id, ok: true, result }, transfer)
      },
      (err: unknown) => {
        send(port, { kind: 'res', id: data.id, ok: false, error: err instanceof Error ? err.message : String(err) })
      },
    )
  })
  port.start()
  void getStore().then(() => {
    send(port, { kind: 'evt', event: 'status', status: snapshotStatus() })
  }).catch(() => {
    send(port, { kind: 'evt', event: 'status', status: snapshotStatus() })
  })
}

const workerScope = self as unknown as {
  addEventListener(type: 'message', listener: (event: MessageEvent<TailscaleAttachPortMessage>) => void): void
}

workerScope.addEventListener('message', (event) => {
  const data = event.data
  if (data && typeof data === 'object' && data.t === 'tailscale-attach-port' && data.port instanceof MessagePort) {
    attachPort(data.port)
  }
})
