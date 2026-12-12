/**
 * Dedicated Remote SSH WASM Worker (`dist/dsh-browser/remote-worker.js`).
 *
 * Hosts the transport-neutral Go SSH + pinned loopback HTTP/WebSocket runtime
 * (`go/ssh`, compressed as `ssh.<hash>.wasm.gz`). Dials remote SSH servers
 * over whichever `NetBackend` the host requires:
 *   - `'wisp'`: `wispBackend(wispUrl)` directly inside this Worker (never loads Tailscale)
 *   - `'tailscale'`: `createTailscaleNetBackend` over an attached Tailscale `MessagePort`
 */
import { wispBackend } from '#unkernel/core/net-wisp.ts'
import type { NetBackend, NetConnection } from 'unkernel/web'
import {
  resolveDistrosUrl,
  resolveWispUrl,
  type DistroManifest,
} from '../../shared/protocol.ts'
import { loadGoWasm } from '../go-wasm.ts'
import { EasyTierWorkerClient } from '../easytier/client.ts'
import { createEasyTierNetBackend } from '../vm/easytier-net.ts'
import { TailscaleWorkerClient } from '../tailscale/client.ts'
import { createTailscaleNetBackend } from '../vm/tailscale-net.ts'
import type {
  RemoteHostKeyInfo,
  RemoteHttpRequestPayload,
  RemoteHttpResponseHeaders,
  RemoteRpcRequest,
  RemoteSshConnectOptions,
  RemoteSshConnectResult,
  RemoteSshExecResult,
  RemoteTransportKind,
  RemoteWorkerEvent,
  RemoteWorkerOutbound,
} from './protocol.ts'

const HOST_KEY_VERIFY_TIMEOUT_MS = 120_000

interface GoDialCallbacks {
  onConnect(remoteAddr?: string): void
  onData(data: Uint8Array): void
  onEnd(): void
  onClose(err?: string): void
}

interface GoDialBridge {
  dial(host: string, port: number, callbacks: GoDialCallbacks): NetConnection
}

interface GoWasmFetchHandle {
  abort(): void
}

interface GoWasmWsHandle {
  send(data: string | Uint8Array): void
  close(code?: number, reason?: string): void
}

interface GoWasmSshRuntime {
  sshConnect(
    cfg: Record<string, unknown>,
    callbacks: {
      onVerifyHostKey: (info: { host: string; port: number; keyType: string; fingerprint: string }) => Promise<boolean>
      onBanner: (banner: string, checkUrl: string) => void
    },
  ): Promise<RemoteSshConnectResult>
  sshExec(connId: number, command: string, timeoutMs?: number): Promise<RemoteSshExecResult>
  sshPing(connId: number, timeoutMs?: number): Promise<boolean>
  sshOpenHttpSession(connId: number, remotePort: number, token?: string): Promise<{ sessionId: number }>
  sshClose(connId: number): void
  fetch(
    sessionId: number,
    req: { method: string; url: string; headers: readonly (readonly [string, string])[]; body?: Uint8Array; redirect?: string },
    callbacks: {
      onHeaders: (h: RemoteHttpResponseHeaders) => void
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
  close(): void
}

const globals = globalThis as unknown as {
  __sshWasmCreateRuntime?: (bridge: GoDialBridge) => GoWasmSshRuntime | Error
}

const workerScope = self as unknown as {
  postMessage(msg: RemoteWorkerOutbound, transfer?: Transferable[]): void
  addEventListener(type: 'message', listener: (event: MessageEvent<RemoteRpcRequest>) => void): void
}

function send(msg: RemoteWorkerOutbound, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) workerScope.postMessage(msg, transfer)
  else workerScope.postMessage(msg)
}

function emit(evt: RemoteWorkerEvent, transfer?: Transferable[]): void {
  send(evt, transfer)
}

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')
}

function formatHostPort(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${String(port)}` : `${host}:${String(port)}`
}

let wasmReadyPromise: Promise<void> | undefined

async function loadDistroManifest(): Promise<DistroManifest> {
  const manifestUrl = new URL('../vm/distro-manifest.json', self.location.href)
  const res = await fetch(manifestUrl)
  if (!res.ok) throw new Error(`Failed to fetch distro-manifest.json: HTTP ${String(res.status)}`)
  return await res.json() as DistroManifest
}

async function ensureSshWasmLoaded(): Promise<void> {
  if (typeof globals.__sshWasmCreateRuntime === 'function') return
  wasmReadyPromise ??= (async () => {
    const manifest = await loadDistroManifest()
    if (!manifest.ssh) {
      throw new Error('distro-manifest.json is missing SSH WASM asset entry')
    }
    const wasmUrl = resolveDistrosUrl(manifest.ssh.wasm, self.location.href, manifest.distrosBase ?? '')
    await loadGoWasm({
      url: wasmUrl,
      expectedBytes: manifest.ssh.wasmBytes,
      onProgress: (loaded, total) => {
        emit({ kind: 'evt', event: 'wasmProgress', loaded, total })
      },
      onExitError: (err) => {
        console.error('[remote-worker] ssh-wasm runtime exited:', err)
      },
    })
    if (typeof globals.__sshWasmCreateRuntime !== 'function') {
      throw new Error('ssh-wasm did not install globalThis.__sshWasmCreateRuntime')
    }
  })().catch((err: unknown) => {
    wasmReadyPromise = undefined
    throw err
  })
  await wasmReadyPromise
}

// Per-transport NetBackend & Go runtime slots.
type WispBackendInstance = ReturnType<typeof wispBackend>
let activeWispUrl: string | null = null
let activeWispBackend: WispBackendInstance | null = null
let wispRuntime: GoWasmSshRuntime | null = null

let tailscaleClient: TailscaleWorkerClient | null = null
let meshBackend: NetBackend | null = null
let meshRuntime: GoWasmSshRuntime | null = null

function getOrCreateWispBackend(url: string): WispBackendInstance {
  if (activeWispBackend !== null && activeWispUrl === url) return activeWispBackend
  activeWispBackend?.close()
  activeWispUrl = url
  activeWispBackend = wispBackend(url)
  return activeWispBackend
}

function createBridge(
  resolveBackend: () => NetBackend,
  resolveRemoteIp: boolean,
): GoDialBridge {
  return {
    dial(host: string, port: number, callbacks: GoDialCallbacks): NetConnection {
      let backend: NetBackend
      try {
        backend = resolveBackend()
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        queueMicrotask(() => { callbacks.onClose(msg) })
        return { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 }
      }

      if (!resolveRemoteIp || isIpLiteral(host)) {
        const remoteAddr = formatHostPort(host, port)
        return backend.connect({ host, port }, {
          onConnect: () => { callbacks.onConnect(remoteAddr) },
          onData: (data) => { callbacks.onData(data) },
          onEnd: () => { callbacks.onEnd() },
          onDrain: () => {},
          onClose: (err) => { callbacks.onClose(err ? err.message : undefined) },
        })
      }

      // Resolve MagicDNS / tailnet hostname to its IP so Go's Tailscale SSH guard
      // sees the real tailnet IP (`100.64.0.0/10` or `fd7a:115c:a1e0::/48`).
      let inner: NetConnection | null = null
      let destroyed = false
      let paused = false
      const pendingWrites: Uint8Array[] = []
      let ended = false

      void backend.lookup(host).then((ips) => {
        if (destroyed) return
        const resolvedIp = ips[0] ?? host
        const remoteAddr = formatHostPort(resolvedIp, port)
        inner = backend.connect({ host: resolvedIp, port }, {
          onConnect: () => { callbacks.onConnect(remoteAddr) },
          onData: (data) => { callbacks.onData(data) },
          onEnd: () => { callbacks.onEnd() },
          onDrain: () => {},
          onClose: (err) => { callbacks.onClose(err ? err.message : undefined) },
        })
        if (paused) inner.pause()
        for (const chunk of pendingWrites.splice(0)) inner.write(chunk)
        if (ended) inner.end()
      }, (err: unknown) => {
        if (destroyed) return
        callbacks.onClose(err instanceof Error ? err.message : String(err))
      })

      return {
        write(data) {
          if (destroyed) return
          if (inner) inner.write(data)
          else pendingWrites.push(data.slice())
        },
        end() {
          if (destroyed) return
          ended = true
          inner?.end()
        },
        destroy() {
          if (destroyed) return
          destroyed = true
          pendingWrites.length = 0
          inner?.destroy()
        },
        pause() {
          paused = true
          inner?.pause()
        },
        resume() {
          paused = false
          inner?.resume()
        },
        get buffered() {
          return inner?.buffered ?? pendingWrites.reduce((acc, c) => acc + c.byteLength, 0)
        },
      }
    },
  }
}

async function getRuntime(transport: RemoteTransportKind, wispUrl?: string): Promise<GoWasmSshRuntime> {
  await ensureSshWasmLoaded()
  if (transport === 'wisp') {
    const effectiveWisp = wispUrl?.trim() || resolveWispUrl(self.location.origin)
    if (!effectiveWisp) {
      throw new Error('No Wisp proxy URL is configured (Settings → DSH Anywhere → Internet egress)')
    }
    getOrCreateWispBackend(effectiveWisp)
    if (wispRuntime === null) {
      const created = globals.__sshWasmCreateRuntime!(createBridge(() => {
        if (activeWispBackend === null) throw new Error('Wisp backend is not initialized')
        return activeWispBackend
      }, false))
      if (created instanceof Error) throw created
      wispRuntime = created
    }
    return wispRuntime
  }

  if (meshBackend === null) {
    throw new Error('Mesh port is not attached to the remote SSH worker')
  }
  if (meshRuntime === null) {
    const created = globals.__sshWasmCreateRuntime!(createBridge(() => {
      if (meshBackend === null) throw new Error('Mesh backend is not attached')
      return meshBackend
    }, true))
    if (created instanceof Error) throw created
    meshRuntime = created
  }
  return meshRuntime
}

let nextConnId = 1
let nextSessionId = 1
const connEntries = new Map<number, { readonly rt: GoWasmSshRuntime; readonly goConnId: number }>()
const sessionEntries = new Map<number, { readonly rt: GoWasmSshRuntime; readonly goSessionId: number }>()
const activeFetches = new Map<number, GoWasmFetchHandle>()
const activeSockets = new Map<number, GoWasmWsHandle>()
const pendingHostKeys = new Map<string, {
  resolve: (ok: boolean) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}>()

function requireConn(connId: number) {
  const entry = connEntries.get(connId)
  if (!entry) throw new Error(`Unknown SSH connection ${String(connId)}`)
  return entry
}

function requireSession(sessionId: number) {
  const entry = sessionEntries.get(sessionId)
  if (!entry) throw new Error(`Unknown remote HTTP session ${String(sessionId)}`)
  return entry
}

async function handleRequest(req: RemoteRpcRequest): Promise<unknown> {
  switch (req.op) {
    case 'attachEasyTierPort': {
      const { port } = req.payload as { port: MessagePort }
      if (!(port instanceof MessagePort)) throw new Error('Missing EasyTier port')
      meshBackend?.close?.()
      meshBackend = createEasyTierNetBackend(new EasyTierWorkerClient(port))
      return { attached: true }
    }
    case 'attachTailscalePort': {
      const { port } = (req.payload ?? {}) as { port?: MessagePort | null }
      meshBackend?.close?.()
      tailscaleClient?.close()
      meshBackend = null
      tailscaleClient = null
      if (port instanceof MessagePort) {
        tailscaleClient = new TailscaleWorkerClient(port)
        meshBackend = createTailscaleNetBackend(tailscaleClient)
      }
      return { attached: meshBackend !== null }
    }

    case 'sshConnect': {
      const opts = req.payload as RemoteSshConnectOptions
      if (opts.authMethod === 'tailscale' && opts.transport !== 'tailscale') {
        throw new Error('Tailscale SSH authentication is only available when transport is Tailscale')
      }
      const rt = await getRuntime(opts.transport, opts.wispUrl)
      const result = await rt.sshConnect(
        {
          host: opts.host,
          port: opts.port ?? 22,
          username: opts.username,
          authMethod: opts.authMethod,
          allowTailscaleAuth: opts.transport === 'tailscale',
          password: opts.password ?? '',
          privateKeyPem: opts.privateKeyPem ?? '',
          passphrase: opts.passphrase ?? '',
          expectedFingerprint: opts.expectedFingerprint ?? '',
          connectTimeoutMs: opts.connectTimeoutMs ?? 20_000,
          checkModeTimeoutMs: opts.checkModeTimeoutMs ?? 300_000,
        },
        {
          onVerifyHostKey: (info) => new Promise<boolean>((resolve, reject) => {
            const requestId = `hk-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
            const timer = setTimeout(() => {
              if (pendingHostKeys.delete(requestId)) {
                reject(new Error('Timed out waiting for SSH host key confirmation'))
              }
            }, HOST_KEY_VERIFY_TIMEOUT_MS)
            pendingHostKeys.set(requestId, { resolve, reject, timer })
            const payload: RemoteHostKeyInfo = { requestId, ...info }
            emit({ kind: 'evt', event: 'hostKeyVerify', info: payload })
          }),
          onBanner: (banner, checkUrl) => {
            if (checkUrl) {
              emit({ kind: 'evt', event: 'sshCheckUrl', host: opts.host, banner, url: checkUrl })
            }
          },
        },
      )

      const connId = nextConnId++
      connEntries.set(connId, { rt, goConnId: result.connId })
      return {
        connId,
        hostKeyType: result.hostKeyType,
        hostKeyFingerprint: result.hostKeyFingerprint,
      } satisfies RemoteSshConnectResult
    }

    case 'sshRespondHostKey': {
      const { requestId, accepted } = req.payload as { requestId: string; accepted: boolean }
      const pending = pendingHostKeys.get(requestId)
      if (pending !== undefined) {
        pendingHostKeys.delete(requestId)
        clearTimeout(pending.timer)
        pending.resolve(accepted)
      }
      return { ok: true }
    }

    case 'sshExec': {
      const { connId, command, timeoutMs } = req.payload as { connId: number; command: string; timeoutMs?: number }
      const entry = requireConn(connId)
      return await entry.rt.sshExec(entry.goConnId, command, timeoutMs)
    }

    case 'sshPing': {
      const { connId, timeoutMs } = req.payload as { connId: number; timeoutMs?: number }
      const entry = requireConn(connId)
      return await entry.rt.sshPing(entry.goConnId, timeoutMs)
    }

    case 'sshOpenHttpSession': {
      const { connId, remotePort, token } = req.payload as { connId: number; remotePort: number; token?: string }
      const entry = requireConn(connId)
      const { sessionId: goSessionId } = await entry.rt.sshOpenHttpSession(entry.goConnId, remotePort, token ?? '')
      const sessionId = nextSessionId++
      sessionEntries.set(sessionId, { rt: entry.rt, goSessionId })
      return { sessionId }
    }

    case 'sshClose': {
      const { connId } = req.payload as { connId: number }
      const entry = connEntries.get(connId)
      connEntries.delete(connId)
      if (entry) entry.rt.sshClose(entry.goConnId)
      return { closed: true }
    }

    case 'httpFetch': {
      const p = req.payload as RemoteHttpRequestPayload
      const entry = requireSession(p.sessionId)
      const handle = entry.rt.fetch(
        entry.goSessionId,
        {
          method: p.method,
          url: p.url,
          headers: p.headers,
          body: p.body,
          redirect: p.redirect,
        },
        {
          onHeaders: (headers) => {
            emit({ kind: 'evt', event: 'httpHeaders', fetchId: p.fetchId, headers })
          },
          onChunk: (chunk) => {
            const copy = new Uint8Array(chunk)
            emit({ kind: 'evt', event: 'httpChunk', fetchId: p.fetchId, chunk: copy }, [copy.buffer])
          },
          onDone: () => {
            activeFetches.delete(p.fetchId)
            emit({ kind: 'evt', event: 'httpDone', fetchId: p.fetchId })
          },
          onError: (error) => {
            activeFetches.delete(p.fetchId)
            emit({ kind: 'evt', event: 'httpError', fetchId: p.fetchId, error })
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
      const entry = requireSession(sessionId)
      const handle = entry.rt.openWebSocket(
        entry.goSessionId,
        { url, protocols, headers },
        {
          onOpen: () => { emit({ kind: 'evt', event: 'wsOpen', wsId }) },
          onMessage: (data, isBinary) => {
            if (isBinary && data instanceof Uint8Array) {
              const copy = new Uint8Array(data)
              emit({ kind: 'evt', event: 'wsMessage', wsId, data: copy, isBinary: true }, [copy.buffer])
            } else {
              emit({ kind: 'evt', event: 'wsMessage', wsId, data: String(data), isBinary: false })
            }
          },
          onClose: (code, reason) => {
            activeSockets.delete(wsId)
            emit({ kind: 'evt', event: 'wsClose', wsId, code, reason })
          },
          onError: (error) => {
            emit({ kind: 'evt', event: 'wsError', wsId, error })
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

    default:
      throw new Error(`Unknown remote-worker op: ${req.op}`)
  }
}

workerScope.addEventListener('message', (event) => {
  const data = event.data
  if (!data || typeof data !== 'object' || data.kind !== 'req') return
  void handleRequest(data).then(
    (result) => {
      send({ kind: 'res', id: data.id, ok: true, result })
    },
    (err: unknown) => {
      send({ kind: 'res', id: data.id, ok: false, error: err instanceof Error ? err.message : String(err) })
    },
  )
})
