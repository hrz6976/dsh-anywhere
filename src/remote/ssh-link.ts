/**
 * Connection, health watchdog, and reconnect state machine for a Remote Host
 * over SSH (`dsh-go` model — mirrors `ssh_link.dart`).
 *
 * Transport-neutral: delegates SSH + pinned loopback HTTP/WebSocket to
 * `RemoteSshWorkerClient`, and only waits on `TailscaleWorkerClient` when the
 * host uses the `'tailscale'` transport.
 *
 * Lifecycle:
 *   idle → (tailscaleStarting) → connecting → (verifyHostKey) → startDsh → login → connected
 *   connected (2 missed 15s keepalive pings) → reconnecting (1s → 30s backoff, max 8 attempts)
 */
import type { RemoteSshWorkerClient } from '../worker/remote/client.ts'
import type { RemoteTransportKind } from '../worker/remote/protocol.ts'
import type { TailscaleWorkerClient } from '../worker/tailscale/client.ts'
import type { RemoteHostConfig, RemoteHostSecret, TailscaleStatus } from '../worker/tailscale/protocol.ts'
import { RemoteDshBootstrap, SharedInstanceConflictError } from './bootstrap.ts'
import type { RemoteDshEndpoint, RemoteLinkPhase, RemoteLinkStatus } from './types.ts'

const PING_INTERVAL_MS = 15_000
const PING_TIMEOUT_MS = 10_000
const MAX_MISSED_PINGS = 2
const INITIAL_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 30_000
const MAX_RECONNECT_ATTEMPTS = 8
const TAILSCALE_START_TIMEOUT_MS = 120_000

export type SshHostLinkEvent =
  | { readonly type: 'status'; readonly status: RemoteLinkStatus }
  | { readonly type: 'session-rebound'; readonly sessionId: number; readonly endpoint: RemoteDshEndpoint }
  | { readonly type: 'endpoint-changed'; readonly sessionId: number; readonly endpoint: RemoteDshEndpoint }

export interface SshHostLinkTimers {
  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval>
  clearInterval(id: ReturnType<typeof setInterval>): void
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>
  clearTimeout(id: ReturnType<typeof setTimeout>): void
}

const defaultTimers: SshHostLinkTimers = {
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (id) => { globalThis.clearInterval(id) },
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => { globalThis.clearTimeout(id) },
}

export interface SshHostLinkOptions {
  readonly remote: RemoteSshWorkerClient
  readonly host: RemoteHostConfig
  readonly transport?: RemoteTransportKind
  readonly wispUrl?: string
  readonly ts?: TailscaleWorkerClient | null
  readonly loadSecret?: () => Promise<RemoteHostSecret | null>
  readonly onHostKeyPinned?: (keyType: string, fingerprint: string) => Promise<void>
  readonly timers?: SshHostLinkTimers
}

export class SshHostLink {
  private readonly remote: RemoteSshWorkerClient
  private readonly ts: TailscaleWorkerClient | null
  private readonly host: RemoteHostConfig
  private readonly transport: RemoteTransportKind
  private readonly wispUrl?: string
  private readonly loadSecret?: () => Promise<RemoteHostSecret | null>
  private readonly onHostKeyPinned?: (keyType: string, fingerprint: string) => Promise<void>
  private readonly timers: SshHostLinkTimers
  private readonly listeners = new Set<(evt: SshHostLinkEvent) => void>()

  private connId: number | null = null
  private currentSessionId: number | null = null
  private currentEndpoint: RemoteDshEndpoint | null = null
  private hostKeyType: string | null = null
  private hostKeyFingerprint: string | null = null

  private phase: RemoteLinkPhase = 'idle'
  private detail = ''
  private error: string | null = null
  private sharedInstanceConflict = false
  private closed = false

  private pingTimer: ReturnType<typeof setInterval> | null = null
  private missedPings = 0
  private pingInFlight = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0
  private reconnecting = false

  constructor(options: SshHostLinkOptions) {
    this.remote = options.remote
    this.ts = options.ts ?? null
    this.host = options.host
    this.transport = options.transport ?? 'tailscale'
    this.wispUrl = options.wispUrl
    this.loadSecret = options.loadSecret
    this.onHostKeyPinned = options.onHostKeyPinned
    this.timers = options.timers ?? defaultTimers
    this.hostKeyType = options.host.hostKeyType ?? null
    this.hostKeyFingerprint = options.host.hostKeyFingerprint ?? null
  }

  get sessionId(): number {
    if (this.currentSessionId === null) {
      throw new Error('Remote SSH HTTP session is not connected')
    }
    return this.currentSessionId
  }

  get endpoint(): RemoteDshEndpoint | null {
    return this.currentEndpoint
  }

  get status(): RemoteLinkStatus {
    return {
      phase: this.phase,
      hostId: this.host.id,
      hostLabel: this.host.label || this.host.host,
      detail: this.detail,
      error: this.error,
      sharedInstanceConflict: this.sharedInstanceConflict,
      hostKeyType: this.hostKeyType,
      hostKeyFingerprint: this.hostKeyFingerprint,
      endpoint: this.currentEndpoint,
    }
  }

  onEvent(listener: (evt: SshHostLinkEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emit(evt: SshHostLinkEvent): void {
    for (const l of this.listeners) l(evt)
  }

  private setStatus(phase: RemoteLinkPhase, detail: string, err: string | null = null, conflict = false): void {
    this.phase = phase
    this.detail = detail
    this.error = err
    this.sharedInstanceConflict = conflict
    this.emit({ type: 'status', status: this.status })
  }

  private async waitForTailscaleRunning(): Promise<void> {
    if (this.transport !== 'tailscale') return
    const ts = this.ts
    if (ts === null) {
      throw new Error('Tailscale client is required for Tailscale transport')
    }

    // Subscribe BEFORE checking status so a `Running` transition cannot be missed.
    let settled = false
    let resolveReady!: () => void
    let rejectReady!: (err: Error) => void
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })

    let timeoutId: ReturnType<typeof setTimeout> | null = null
    let unsub: (() => void) | null = null
    const cleanup = (): void => {
      unsub?.()
      unsub = null
      if (timeoutId !== null) {
        this.timers.clearTimeout(timeoutId)
        timeoutId = null
      }
    }
    const finishOk = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolveReady()
    }
    const finishErr = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      rejectReady(err)
    }

    const inspectStatus = (st: TailscaleStatus): void => {
      if (this.closed) {
        finishErr(new Error('Remote link closed'))
      } else if (st.phase === 'locked-by-other-tab' || st.phase === 'error') {
        finishErr(new Error(st.error ?? 'Tailscale failed to start'))
      } else if (st.ipnState === 'Running') {
        finishOk()
      } else if (st.ipnState === 'NeedsLogin' && !st.authUrl) {
        void ts.login().catch(() => {})
      }
    }

    unsub = ts.onEvent((evt) => {
      if (evt.event === 'status') inspectStatus(evt.status)
    })
    timeoutId = this.timers.setTimeout(() => {
      finishErr(new Error('Timed out waiting for Tailscale to connect'))
    }, TAILSCALE_START_TIMEOUT_MS)

    try {
      let st = await ts.getStatus()
      if (st.phase === 'idle') {
        this.setStatus('tailscaleStarting', 'Connecting to Tailscale tailnet…')
        st = await ts.start()
      }
      inspectStatus(st)
      if (!settled) {
        this.setStatus('tailscaleStarting', 'Connecting to Tailscale tailnet…')
      }
      await readyPromise
    } finally {
      cleanup()
    }
  }

  async open(options?: { forceRestart?: boolean; suppressFailedStatus?: boolean }): Promise<{ sessionId: number; endpoint: RemoteDshEndpoint }> {
    if (this.closed) throw new Error('Remote link is closed')
    this.stopPingWatchdog()
    this.clearReconnectTimer()

    try {
      await this.waitForTailscaleRunning()

      const secret = this.loadSecret ? await this.loadSecret() : null

      this.setStatus('connecting', `Connecting to ${this.host.username}@${this.host.host}:${String(this.host.port)}…`)
      const conn = await this.remote.sshConnect({
        transport: this.transport,
        wispUrl: this.wispUrl,
        host: this.host.host,
        port: this.host.port,
        username: this.host.username,
        authMethod: this.host.authMethod,
        password: secret?.password,
        privateKeyPem: secret?.privateKeyPem,
        passphrase: secret?.passphrase,
        expectedFingerprint: this.hostKeyFingerprint ?? undefined,
      })
      if (this.closed) {
        await this.remote.sshClose(conn.connId).catch(() => {})
        throw new Error('Remote link closed')
      }

      this.connId = conn.connId
      const prevFp = this.hostKeyFingerprint
      this.hostKeyType = conn.hostKeyType || this.hostKeyType
      this.hostKeyFingerprint = conn.hostKeyFingerprint || this.hostKeyFingerprint
      if (conn.hostKeyFingerprint && conn.hostKeyFingerprint !== prevFp) {
        await this.onHostKeyPinned?.(conn.hostKeyType, conn.hostKeyFingerprint).catch(() => {})
      }

      let endpoint: RemoteDshEndpoint
      if (this.host.mode === 'attachOnly') {
        const remotePort = this.host.remotePort
        if (!remotePort || remotePort <= 0 || remotePort > 65535) {
          throw new Error('Attach-only mode requires a valid remote port.')
        }
        endpoint = {
          port: remotePort,
          token: secret?.attachToken ?? '',
          reused: true,
          authority: `127.0.0.1:${String(remotePort)}`,
        }
      } else {
        this.setStatus('startDsh', 'Checking remote dsh web…')
        const bootstrap = new RemoteDshBootstrap(
          { exec: (command, timeoutMs) => this.remote.sshExec(conn.connId, command, timeoutMs) },
          {
            launchCommand: this.host.launchCommand,
            workingDirectory: this.host.workingDirectory,
          },
        )
        endpoint = await bootstrap.ensureRunning({
          forceRestart: options?.forceRestart,
          onDetail: (d) => { this.setStatus('startDsh', d) },
        })
      }

      if (this.closed) {
        await this.remote.sshClose(conn.connId).catch(() => {})
        throw new Error('Remote link closed')
      }

      this.setStatus('login', `Authenticating with ${endpoint.authority}…`)
      const { sessionId } = await this.remote.sshOpenHttpSession(conn.connId, endpoint.port, endpoint.token)

      const prevEndpoint = this.currentEndpoint
      this.currentSessionId = sessionId
      this.currentEndpoint = endpoint
      this.reconnectAttempt = 0
      this.reconnecting = false
      this.missedPings = 0

      this.setStatus('connected', `Connected to ${this.host.label || this.host.host} (${endpoint.authority})`)
      this.startPingWatchdog()

      if (prevEndpoint !== null) {
        const same = prevEndpoint.port === endpoint.port && prevEndpoint.token === endpoint.token
        this.emit({
          type: same ? 'session-rebound' : 'endpoint-changed',
          sessionId,
          endpoint,
        })
      }
      return { sessionId, endpoint }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      const conflict = err instanceof SharedInstanceConflictError
      if (!options?.suppressFailedStatus || conflict) {
        this.setStatus('failed', conflict ? 'Conflicting managed dsh web instance' : 'Connection failed', msg, conflict)
      }
      throw err
    }
  }

  async restartManaged(): Promise<{ sessionId: number; endpoint: RemoteDshEndpoint }> {
    await this.dropActiveSsh()
    return await this.open({ forceRestart: true })
  }

  /** Interrupt backoff, recover from failed state, or verify liveness (called on `online` / `visibilitychange`). */
  kick(): void {
    if (this.closed) return
    if (this.reconnectTimer !== null) {
      this.clearReconnectTimer()
      void this.attemptReconnect()
      return
    }
    if (this.phase === 'failed' && !this.sharedInstanceConflict) {
      this.retry()
      return
    }
    if (this.phase === 'connected') {
      void this.runSinglePing()
    }
  }

  retry(): void {
    if (this.closed) return
    this.reconnectAttempt = 0
    this.reconnecting = false
    this.clearReconnectTimer()
    void this.open().catch(() => {})
  }

  private startPingWatchdog(): void {
    this.stopPingWatchdog()
    this.pingTimer = this.timers.setInterval(() => {
      void this.runSinglePing()
    }, PING_INTERVAL_MS)
  }

  private stopPingWatchdog(): void {
    if (this.pingTimer !== null) {
      this.timers.clearInterval(this.pingTimer)
      this.pingTimer = null
    }
  }

  private async runSinglePing(): Promise<void> {
    if (this.closed || this.pingInFlight || this.connId === null) return
    this.pingInFlight = true
    const id = this.connId
    try {
      await this.remote.sshPing(id, PING_TIMEOUT_MS)
      this.missedPings = 0
    } catch {
      this.missedPings += 1
      if (this.missedPings >= MAX_MISSED_PINGS && !this.closed && this.connId === id) {
        this.triggerReconnect('SSH keepalive timed out')
      }
    } finally {
      this.pingInFlight = false
    }
  }

  private triggerReconnect(reason: string): void {
    if (this.closed || this.reconnecting) return
    this.reconnecting = true
    this.stopPingWatchdog()
    void this.dropActiveSsh().finally(() => {
      if (!this.closed) this.scheduleNextReconnect(reason)
    })
  }

  private scheduleNextReconnect(reason: string): void {
    if (this.closed) return
    if (this.reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
      this.reconnecting = false
      this.setStatus('failed', 'Reconnect limit reached', reason)
      return
    }
    const delayMs = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * (2 ** this.reconnectAttempt))
    this.reconnectAttempt += 1
    this.setStatus('reconnecting', `Reconnecting (${String(this.reconnectAttempt)}/${String(MAX_RECONNECT_ATTEMPTS)})…`, reason)
    this.clearReconnectTimer()
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null
      void this.attemptReconnect()
    }, delayMs)
  }

  private async attemptReconnect(): Promise<void> {
    if (this.closed) return
    try {
      await this.open({ suppressFailedStatus: true })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      if (err instanceof SharedInstanceConflictError) {
        this.reconnecting = false
        return
      }
      this.scheduleNextReconnect(msg)
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      this.timers.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private async dropActiveSsh(): Promise<void> {
    const id = this.connId
    this.connId = null
    if (id !== null) {
      await this.remote.sshClose(id).catch(() => {})
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.stopPingWatchdog()
    this.clearReconnectTimer()
    await this.dropActiveSsh()
  }
}
