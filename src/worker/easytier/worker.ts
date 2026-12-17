import { meshPorts, sharedStart } from '../net/mesh-ports.ts'
/**
 * Dedicated EasyTier Worker (`dist/dsh-browser/easytier-worker.js`).
 *
 * Hosts a single EasyTier WASI WASM node (`prebuilds/easytier.wasm.gz`),
 * coordinates multi-tab ownership via `navigator.locks`, persists node config
 * and instance identity in IndexedDB, and serves attached `MessagePort` clients
 * (Page, local `dsh-host` Worker, and `unkernel` VM Worker).
 */
import {
  resolveDistrosUrl,
  type DistroManifest,
} from '../../shared/protocol.ts'
import { decodeDnsAResponse, encodeDnsAQuery } from './dns.ts'
import { EasyTierMonitor } from './metrics.ts'
import {
  EASYTIER_LOCK_NAME,
  encodeEasyTierToml,
  isEasyTierAttachPortMessage,
  isValidIpv4Address,
  isValidIpv4Cidr,
  type EasyTierNodeConfig,
  type EasyTierRpcRequest,
  type EasyTierStartOptions,
  type EasyTierStatus,
  type EasyTierWorkerEvent,
  type EasyTierWorkerOutbound,
  type EasyTierWorkerPhase,
} from './protocol.ts'
import {
  compileEasyTierWasm,
  EasyTierWasmRuntime,
  supportsEasyTierJspi,
  type EasyTierTcpStreamHandle,
  type EasyTierUdpSocketHandle,
} from './runtime.ts'
import { EasyTierStateStore } from './state-store.ts'

const MAX_TCP_WRITE_QUEUE_BYTES = 2 << 20
const DNS_SERVERS = ['1.1.1.1', '8.8.8.8'] as const
const DNS_TIMEOUT_MS = 5_000

interface ActiveTcpStream {
  readonly port: MessagePort
  readonly streamId: number
  stream: EasyTierTcpStreamHandle | null
  traffic?: EasyTierMonitor['traffic']
  queue: Uint8Array[]
  buffered: number
  wantEnd: boolean
  writing: boolean
  closed: boolean
}

interface ActiveUdpFlow {
  readonly port: MessagePort
  readonly flowId: number
  readonly targetIpv4: string
  readonly targetPort: number
  socket: EasyTierUdpSocketHandle | null
  traffic?: EasyTierMonitor['traffic']
  closed: boolean
}

const createStreams = () => ({
  activeTcp: new Map<number, ActiveTcpStream>(),
  activeUdp: new Map<number, ActiveUdpFlow>(),
})
const ports = meshPorts(createStreams, closeStreams)
const startShared = sharedStart(startNode)

let storePromise: Promise<EasyTierStateStore> | undefined
let compiledModulePromise: Promise<WebAssembly.Module> | undefined
let releaseLock: (() => void) | null = null
let lockAcquired = false
let runtime: EasyTierWasmRuntime | null = null
let monitor: EasyTierMonitor | null = null

let phase: EasyTierWorkerPhase = supportsEasyTierJspi() ? 'idle' : 'unsupported'
let connections = 0
let peerCount = 0
let activeIpv4: string | null = null
let tunnelPort: MessagePort | null = null
let lastError: string | null = supportsEasyTierJspi()
  ? null
  : 'EasyTier requires WebAssembly JSPI support (Chrome/Edge 137+ or Firefox 153+).'
let currentConfig: EasyTierNodeConfig = {}
let dnsTxId = 1

function getStore(): Promise<EasyTierStateStore> {
  return (storePromise ??= EasyTierStateStore.open().then((s) => {
    currentConfig = s.getConfig()
    return s
  }))
}

function snapshotStatus(): EasyTierStatus {
  return {
    phase,
    running: phase === 'running' && runtime !== null,
    connections,
    peerCount,
    ipv4: activeIpv4,
    config: { ...currentConfig },
    error: lastError,
  }
}

function send(port: MessagePort, msg: EasyTierWorkerOutbound, transfer?: Transferable[]): void {
  try {
    if (transfer && transfer.length > 0) port.postMessage(msg, transfer)
    else port.postMessage(msg)
  } catch {
    ports.detach(port)
  }
}

function broadcast(evt: EasyTierWorkerEvent): void {
  for (const port of ports.keys()) send(port, evt)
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
    void locks.request(EASYTIER_LOCK_NAME, { ifAvailable: true }, (lock) => {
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

async function ensureWasmCompiled(): Promise<WebAssembly.Module> {
  compiledModulePromise ??= (async () => {
    phase = 'loading-wasm'
    lastError = null
    broadcastStatus()

    const manifest = await loadDistroManifest()
    if (!manifest.easytier) {
      throw new Error('distro-manifest.json is missing EasyTier WASM asset entry')
    }
    const wasmUrl = resolveDistrosUrl(manifest.easytier.wasm, self.location.href, manifest.distrosBase ?? '')
    return await compileEasyTierWasm({
      url: wasmUrl,
      expectedBytes: manifest.easytier.wasmBytes,
      onProgress: (loaded, total) => {
        broadcast({ kind: 'evt', event: 'wasmProgress', loaded, total })
      },
    })
  })().catch((err: unknown) => {
    compiledModulePromise = undefined
    phase = 'error'
    lastError = err instanceof Error ? err.message : String(err)
    broadcastStatus()
    throw err
  })
  return await compiledModulePromise
}

function closeStreams({ activeTcp, activeUdp }: ReturnType<typeof createStreams>, reason: string | null = null): void {
  for (const [id, st] of [...activeTcp]) {
    activeTcp.delete(id)
    st.closed = true
    st.queue.length = 0
    void st.stream?.close().catch(() => {})
    send(st.port, { kind: 'evt', event: 'tcpClose', streamId: st.streamId, error: reason })
  }
  for (const [id, flow] of [...activeUdp]) {
    activeUdp.delete(id)
    flow.closed = true
    void flow.socket?.close().catch(() => {})
    send(flow.port, { kind: 'evt', event: 'udpClose', flowId: flow.flowId, error: reason })
  }
}

async function stopNode(): Promise<EasyTierStatus> {
  for (const client of ports.values()) closeStreams(client, 'EasyTier stopped')
  const prev = runtime
  runtime = null
  monitor = null
  connections = 0
  peerCount = 0
  activeIpv4 = null
  if (prev !== null) {
    await prev.stop().catch(() => {})
  }
  releaseLock?.()
  phase = supportsEasyTierJspi() ? 'idle' : 'unsupported'
  lastError = supportsEasyTierJspi()
    ? null
    : 'EasyTier requires WebAssembly JSPI support (Chrome/Edge 137+ or Firefox 153+).'
  broadcastStatus()
  return snapshotStatus()
}

async function refreshHealth(): Promise<void> {
  if (runtime === null) return
  try {
    const h = await runtime.health()
    if (h.connections !== connections) {
      connections = h.connections
      broadcastStatus()
    }
  } catch {
    // Ignore transient health errors during shutdown.
  }
}

async function startNode(options?: EasyTierStartOptions): Promise<EasyTierStatus> {
  if (!supportsEasyTierJspi()) {
    phase = 'unsupported'
    lastError = 'EasyTier requires WebAssembly JSPI support (Chrome/Edge 137+ or Firefox 153+).'
    broadcastStatus()
    return snapshotStatus()
  }

  if (runtime && options === undefined) return snapshotStatus()
  const store = await getStore()
  const config = { ...store.getConfig(), ...options }
  const toml = encodeEasyTierToml({ ...config, instanceId: store.getInstanceId() })
  currentConfig = options === undefined ? config : await store.setConfig(config)

  if (runtime !== null) {
    await stopNode()
  }

  const gotLock = await acquireSingleOwnerLock()
  if (!gotLock) {
    phase = 'locked-by-other-tab'
    lastError = 'EasyTier is already active in another browser tab.'
    broadcastStatus()
    return snapshotStatus()
  }

  try {
    const module = await ensureWasmCompiled()
    phase = 'starting'
    lastError = null
    connections = 0
    peerCount = 0
    activeIpv4 = (currentConfig.ipv4 ?? '').trim() || null
    broadcastStatus()

    const created = new EasyTierWasmRuntime(module, toml, undefined, (evt) => {
      if (evt.kind === 'dhcp_ipv4') {
        activeIpv4 = isValidIpv4Cidr(evt.message) ? evt.message : null
        broadcastStatus()
      } else if (evt.kind === 'peer_added') {
        lastError = null
        peerCount += 1
        void refreshHealth()
        broadcastStatus()
      } else if (evt.kind === 'peer_removed') {
        peerCount = Math.max(0, peerCount - 1)
        void refreshHealth()
        broadcastStatus()
      } else if (evt.kind === 'peer_connection_added' || evt.kind === 'peer_connection_removed') {
        void refreshHealth()
      } else if (evt.kind === 'connect_error' && peerCount === 0) {
        lastError = evt.message
        broadcastStatus()
      }
      broadcast({ kind: 'evt', event: 'coreEvent', coreKind: evt.kind, message: evt.message })
    }, (packet) => {
      if (monitor?.receive(packet)) return
      if (tunnelPort && packet.length >= 20 && packet[0]! >> 4 === 4) {
        send(tunnelPort, { kind: 'evt', event: 'packets', packets: [packet] }, [packet.buffer])
      }
    })
    await created.ready
    runtime = created
    monitor = new EasyTierMonitor(created, Boolean(config.exitNodes?.length))
    phase = 'running'
    const h = await created.health()
    connections = h.connections
    broadcastStatus()
    return snapshotStatus()
  } catch (err: unknown) {
    releaseLock?.()
    runtime = null
    monitor = null
    phase = 'error'
    lastError = err instanceof Error ? err.message : String(err)
    broadcastStatus()
    throw err
  }
}

function requireRuntime(): EasyTierWasmRuntime {
  if (runtime === null || phase !== 'running') {
    throw new Error('EasyTier is not connected. Connect it under Settings → Network → Private networks.')
  }
  return runtime
}

async function resolveNameOverEasyTier(name: string): Promise<string[]> {
  const clean = name.trim().replace(/\.$/, '')
  if (isValidIpv4Address(clean)) return [clean]
  const rt = requireRuntime()

  let lastErr: unknown
  for (const server of DNS_SERVERS) {
    const txId = (dnsTxId++ & 0xffff) || 1
    let sock: EasyTierUdpSocketHandle | null = null
    try {
      const query = encodeDnsAQuery(clean, txId)
      sock = await rt.bindUdp(0, DNS_TIMEOUT_MS)
      await sock.send(query, server, 53)
      const reply = await Promise.race([
        sock.receive(4096),
        new Promise<never>((_, reject) => {
          setTimeout(() => { reject(new Error(`DNS query to ${server} timed out`)) }, DNS_TIMEOUT_MS)
        }),
      ])
      const ips = decodeDnsAResponse(reply.data, txId)
      if (ips.length > 0) return ips
      throw Object.assign(new Error(`ENOTFOUND: ${clean}`), { code: 'ENOTFOUND' })
    } catch (err) {
      lastErr = err
    } finally {
      await sock?.close().catch(() => {})
    }
  }
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr ?? 'lookup failed')
  throw new Error(`ENOTFOUND ${clean}: ${msg}`)
}

async function resolveIpv4Target(host: string): Promise<string> {
  if (isValidIpv4Address(host)) return host
  const ips = await resolveNameOverEasyTier(host)
  if (ips.length === 0) throw new Error(`ENOTFOUND: ${host}`)
  return ips[0]!
}

// ── TCP Stream Pump ──────────────────────────────────────────────────────────

function finishTcpStream(st: ActiveTcpStream, err: string | null): void {
  if (st.closed) return
  st.closed = true
  ports.get(st.port)?.activeTcp.delete(st.streamId)
  st.queue.length = 0
  st.buffered = 0
  const handle = st.stream
  st.stream = null
  if (handle !== null) void handle.close().catch(() => {})
  send(st.port, { kind: 'evt', event: 'tcpClose', streamId: st.streamId, error: err })
}

async function pumpTcpWrites(st: ActiveTcpStream): Promise<void> {
  if (st.writing || st.closed || st.stream === null) return
  st.writing = true
  try {
    while (!st.closed && st.stream !== null) {
      const chunk = st.queue.shift()
      if (chunk !== undefined) {
        let offset = 0
        while (offset < chunk.byteLength && !st.closed && st.stream !== null) {
          const written = await st.stream.write(chunk.subarray(offset))
          if (written <= 0) throw new Error('EasyTier TCP write returned 0')
          if (st.traffic) st.traffic.txBytes += written
          offset += written
        }
        st.buffered = Math.max(0, st.buffered - chunk.byteLength)
        if (!st.closed) {
          send(st.port, { kind: 'evt', event: 'tcpDrain', streamId: st.streamId, buffered: st.buffered })
        }
        continue
      }
      if (st.wantEnd) {
        st.wantEnd = false
        await st.stream.shutdownWrite()
      }
      break
    }
  } catch (err: unknown) {
    finishTcpStream(st, err instanceof Error ? err.message : String(err))
  } finally {
    st.writing = false
  }
}

async function openTcpStream(port: MessagePort, streamId: number, host: string, remotePort: number): Promise<void> {
  const rt = requireRuntime()
  const st: ActiveTcpStream = {
    port,
    streamId,
    stream: null,
    queue: [],
    buffered: 0,
    wantEnd: false,
    writing: false,
    closed: false,
  }
  ports.get(port)!.activeTcp.set(streamId, st)

  void (async () => {
    try {
      const ipv4 = await resolveIpv4Target(host)
      st.traffic = await monitor?.trafficFor(ipv4)
      if (st.closed) return
      const stream = await rt.connectTcp(ipv4, remotePort, 20_000)
      if (st.closed) {
        await stream.close().catch(() => {})
        return
      }
      st.stream = stream
      send(port, { kind: 'evt', event: 'tcpConnect', streamId })
      void pumpTcpWrites(st)

      while (!st.closed) {
        const { data, eof } = await stream.read(32 * 1024)
        if (st.closed) break
        if (data.byteLength > 0) {
          if (st.traffic) st.traffic.rxBytes += data.byteLength
          const copy = new Uint8Array(data)
          send(port, { kind: 'evt', event: 'tcpData', streamId, data: copy }, [copy.buffer])
        }
        if (eof) {
          send(port, { kind: 'evt', event: 'tcpEnd', streamId })
          finishTcpStream(st, null)
          return
        }
      }
    } catch (err: unknown) {
      finishTcpStream(st, err instanceof Error ? err.message : String(err))
    }
  })()
}

// ── UDP Flow Pump ────────────────────────────────────────────────────────────

function finishUdpFlow(flow: ActiveUdpFlow, err: string | null): void {
  if (flow.closed) return
  flow.closed = true
  ports.get(flow.port)?.activeUdp.delete(flow.flowId)
  const sock = flow.socket
  flow.socket = null
  if (sock !== null) void sock.close().catch(() => {})
  send(flow.port, { kind: 'evt', event: 'udpClose', flowId: flow.flowId, error: err })
}

async function openUdpFlow(port: MessagePort, flowId: number, host: string, remotePort: number): Promise<void> {
  const rt = requireRuntime()
  const targetIpv4 = await resolveIpv4Target(host)
  const flow: ActiveUdpFlow = {
    port,
    flowId,
    targetIpv4,
    targetPort: remotePort,
    traffic: await monitor?.trafficFor(targetIpv4),
    socket: null,
    closed: false,
  }
  const streams = ports.get(port)
  if (!streams || rt !== runtime) throw new Error('EasyTier port closed')
  streams.activeUdp.set(flowId, flow)

  const sock = await rt.bindUdp(0, 10_000)
  if (flow.closed) {
    await sock.close().catch(() => {})
    return
  }
  flow.socket = sock

  void (async () => {
    try {
      while (!flow.closed) {
        const { data } = await sock.receive(65_535)
        if (flow.closed) break
        if (data.byteLength > 0) {
          if (flow.traffic) flow.traffic.rxBytes += data.byteLength
          const copy = new Uint8Array(data)
          send(port, { kind: 'evt', event: 'udpMessage', flowId, data: copy }, [copy.buffer])
        }
      }
    } catch (err: unknown) {
      finishUdpFlow(flow, err instanceof Error ? err.message : String(err))
    }
  })()
}

// ── RPC Dispatch ─────────────────────────────────────────────────────────────

async function handleRequest(port: MessagePort, req: EasyTierRpcRequest): Promise<unknown> {
  const store = await getStore()
  const streams = ports.get(port)
  if (!streams) throw new Error('Mesh port closed')
  const { activeTcp, activeUdp } = streams
  if (req.op === 'detach') {
    if (port === tunnelPort) tunnelPort = null
    ports.detach(port)
    return
  }
  switch (req.op) {
    case 'createPort': {
      const channel = new MessageChannel()
      attachPort(channel.port2)
      return channel.port1
    }
    case 'attachTunnel':
      tunnelPort = port
      return
    case 'sendPackets':
      if (port !== tunnelPort) throw new Error('EasyTier VM tunnel detached')
      return requireRuntime().sendPackets(req.payload as Uint8Array[])
    case 'getStatus':
      await refreshHealth()
      return snapshotStatus()
    case 'getMetrics':
      return monitor?.sample() ?? null
    case 'checkExit':
      if (!monitor || !activeIpv4 || !peerCount) return null
      return monitor.checkExit(activeIpv4, resolveNameOverEasyTier)
    case 'start':
      return await startShared(req.payload as EasyTierStartOptions | undefined)
    case 'stop':
      return await stopNode()
    case 'setConfig': {
      const patch = (req.payload ?? {}) as Partial<EasyTierNodeConfig>
      currentConfig = await store.setConfig(patch)
      broadcastStatus()
      return snapshotStatus()
    }
    case 'flush':
      await store.flush()
      return { flushed: true }
    case 'resetState':
      await stopNode()
      await store.clearAll()
      currentConfig = {}
      broadcastStatus()
      return { reset: true }
    case 'netLookup': {
      const { name } = req.payload as { name: string }
      return await resolveNameOverEasyTier(name)
    }
    case 'netTcpOpen': {
      const { streamId, host, port: remotePort } = req.payload as { streamId: number; host: string; port: number }
      await openTcpStream(port, streamId, host, remotePort)
      return { ok: true }
    }
    case 'netTcpWrite': {
      const { streamId, data } = req.payload as { streamId: number; data: Uint8Array }
      const st = activeTcp.get(streamId)
      if (!st || st.closed || st.wantEnd) return { buffered: 0 }
      if (st.buffered + data.byteLength > MAX_TCP_WRITE_QUEUE_BYTES) {
        finishTcpStream(st, 'TCP write buffer overflow')
        return { buffered: 0 }
      }
      st.queue.push(data)
      st.buffered += data.byteLength
      void pumpTcpWrites(st)
      return { buffered: st.buffered }
    }
    case 'netTcpEnd': {
      const { streamId } = req.payload as { streamId: number }
      const st = activeTcp.get(streamId)
      if (st && !st.closed) {
        st.wantEnd = true
        void pumpTcpWrites(st)
      }
      return { ok: true }
    }
    case 'netTcpDestroy': {
      const { streamId } = req.payload as { streamId: number }
      const st = activeTcp.get(streamId)
      if (st) {
        st.closed = true
        activeTcp.delete(streamId)
        st.queue.length = 0
        void st.stream?.close().catch(() => {})
      }
      return { ok: true }
    }
    case 'netUdpOpen': {
      const { flowId, host, port: remotePort } = req.payload as { flowId: number; host: string; port: number }
      await openUdpFlow(port, flowId, host, remotePort)
      return { ok: true }
    }
    case 'netUdpSend': {
      const { flowId, data } = req.payload as { flowId: number; data: Uint8Array }
      const flow = activeUdp.get(flowId)
      if (flow && !flow.closed && flow.socket !== null) {
        const sent = await flow.socket.send(data, flow.targetIpv4, flow.targetPort)
        if (flow.traffic) flow.traffic.txBytes += sent
      }
      return { ok: true }
    }
    case 'netUdpClose': {
      const { flowId } = req.payload as { flowId: number }
      const flow = activeUdp.get(flowId)
      if (flow) {
        flow.closed = true
        activeUdp.delete(flowId)
        void flow.socket?.close().catch(() => {})
      }
      return { ok: true }
    }
    default:
      throw new Error(`Unknown EasyTier worker RPC op "${req.op}"`)
  }
}

function attachPort(port: MessagePort): void {
  ports.attach(port)
  port.addEventListener('close', () => {
    if (port === tunnelPort) tunnelPort = null
  }, { once: true })
  port.addEventListener('message', (event: MessageEvent<EasyTierRpcRequest>) => {
    const req = event.data
    if (!req || typeof req !== 'object' || req.kind !== 'req' || typeof req.id !== 'number') return
    handleRequest(port, req).then(
      (result) => {
        const transfer = result instanceof MessagePort ? [result] : undefined
        send(port, { kind: 'res', id: req.id, ok: true, result }, transfer)
      },
      (err: unknown) => {
        send(port, { kind: 'res', id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) })
      },
    )
  })
  port.start()
  void getStore().then(() => {
    send(port, { kind: 'evt', event: 'status', status: snapshotStatus() })
  })
}

self.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (isEasyTierAttachPortMessage(event.data)) {
    attachPort(event.data.port)
  }
})
