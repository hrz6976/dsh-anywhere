/**
 * Connection, health watchdog, and reconnect state machine for a Remote Host
 * over Tailscale SSH (`dsh-go` model — mirrors `ssh_link.dart`).
 *
 * Lifecycle:
 *   idle → tailscaleStarting → connecting → (verifyHostKey) → startDsh → tunnel → login → connected
 *   connected (2 missed 15s keepalive pings) → reconnecting (1s → 30s backoff, max 8 attempts)
 *
 * On reconnect:
 * - If remote `dsh web` is still on the same `port` & `token`, rebinds `sessionId`
 *   transparently so upstream `ConnectionController` reopens `/api/remote.mux` without page reload.
 * - If `port` or `token` changed, emits `'endpoint-changed'` with the new `sessionId`.
 */
import type { TailscaleWorkerClient } from '../worker/tailscale/client.ts'
import type { RemoteHostConfig, TailscaleStatus } from '../worker/tailscale/protocol.ts'
import { RemoteDshBootstrap, SharedInstanceConflictError } from './bootstrap.ts'
import type { RemoteDshEndpoint, RemoteLinkPhase, RemoteLinkStatus } from './types.ts'

const PING_INTERVAL_MS = 15_000
const PING_TIMEOUT_MS = 10_000
const MAX_MISSED_PINGS = 2
const INITIAL_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 30_000
const MAX_RECONNECT_ATTEMPTS = 8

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

export class SshHostLink {
  private readonly ts: TailscaleWorkerClient
  private readonly host: RemoteHostConfig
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

  constructor(
    ts: TailscaleWorkerClient,
    host: RemoteHostConfig,
    timers: SshHostLinkTimers = defaultTimers,
  ) {
    this.ts = ts
    this.host = host
    this.timers = timers
    this.hostKeyType = host.hostKeyType ?? null
    this.hostKeyFingerprint = host.hostKeyFingerprint ?? null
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
    let st: TailscaleStatus = await this.ts.getStatus()
    if (st.phase === 'idle') {
      st = await this.ts.start()
    }
    if (st.phase === 'locked-by-other-tab') {
      throw new Error(st.error ?? 'Tailscale is active in another browser tab.')
    }
    if (st.ipnState === 'Running') return

    this.setStatus('tailscaleStarting', 'Connecting to Tailscale tailnet…')
    if (st.ipnState === 'NeedsLogin' && !st.config.authKey) {
      await this.ts.login()
    }

    await new Promise<void>((resolve, reject) => {
      const unsub = this.ts.onEvent((evt) => {
        if (this.closed) {
          unsub()
          reject(new Error('Remote link closed'))
          return
        }
        if (evt.event === 'status') {
          if (evt.status.phase === 'locked-by-other-tab' || evt.status.phase === 'error') {
            unsub()
            reject(new Error(evt.status.error ?? 'Tailscale failed to start'))
          } else if (evt.status.ipnState === 'NeedsLogin' && !evt.status.config.authKey && !evt.status.authUrl) {
            void this.ts.login().catch(() => {})
          } else if (evt.status.ipnState === 'Running') {
            unsub()
            resolve()
          }
        }
      })
    })
  }

  async open(options?: { forceRestart?: boolean }): Promise<{ sessionId: number; endpoint: RemoteDshEndpoint }> {
    if (this.closed) throw new Error('Remote link is closed')
    this.stopPingWatchdog()
    this.clearReconnectTimer()

    try {
      await this.waitForTailscaleRunning()

      this.setStatus('connecting', `Connecting to ${this.host.username}@${this.host.host}:${String(this.host.port)}…`)
      const conn = await this.ts.sshConnect({
        hostId: this.host.id,
        host: this.host.host,
        port: this.host.port,
        username: this.host.username,
        authMethod: this.host.authMethod,
        expectedFingerprint: this.hostKeyFingerprint ?? undefined,
      })
      if (this.closed) {
        await this.ts.sshClose(conn.connId).catch(() => {})
        throw new Error('Remote link closed')
      }

      this.connId = conn.connId
      this.hostKeyType = conn.hostKeyType || this.hostKeyType
      this.hostKeyFingerprint = conn.hostKeyFingerprint || this.hostKeyFingerprint

      let endpoint: RemoteDshEndpoint
      if (this.host.mode === 'attachOnly') {
        const remotePort = this.host.remotePort
        if (!remotePort || remotePort <= 0 || remotePort > 65535) {
          throw new Error('Attach-only mode requires a valid remote port.')
        }
        const secret = await this.ts.getHostSecret(this.host.id)
        endpoint = {
          port: remotePort,
          token: secret?.attachToken ?? '',
          reused: true,
          authority: `127.0.0.1:${String(remotePort)}`,
        }
      } else {
        this.setStatus('startDsh', 'Checking remote dsh web…')
        const bootstrap = new RemoteDshBootstrap(
          { exec: (command, timeoutMs) => this.ts.sshExec(conn.connId, command, timeoutMs) },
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
        await this.ts.sshClose(conn.connId).catch(() => {})
        throw new Error('Remote link closed')
      }

      this.setStatus('login', `Authenticating with ${endpoint.authority}…`)
      const { sessionId } = await this.ts.sshOpenHttpSession(conn.connId, endpoint.port, endpoint.token)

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
      this.setStatus('failed', conflict ? 'Conflicting managed dsh web instance' : 'Connection failed', msg, conflict)
      throw err
    }
  }

  async restartManaged(): Promise<{ sessionId: number; endpoint: RemoteDshEndpoint }> {
    await this.dropActiveSsh()
    return await this.open({ forceRestart: true })
  }

  /** Interrupt backoff or immediately verify liveness (called on `online` / `visibilitychange`). */
  kick(): void {
    if (this.closed) return
    if (this.reconnectTimer !== null) {
      this.clearReconnectTimer()
      void this.attemptReconnect()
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
      await this.ts.sshPing(id, PING_TIMEOUT_MS)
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
      await this.open()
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
      await this.ts.sshClose(id).catch(() => {})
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
