/**
 * Typed wire contract between the Dedicated Remote SSH Worker
 * (`src/worker/remote/worker.ts`) and the browser Page (`RemoteSshWorkerClient`).
 */
import type { RemoteAuthMethod } from '../tailscale/protocol.ts'

export type RemoteTransportKind = 'wisp' | 'tailscale'

export interface RemoteHostKeyInfo {
  readonly requestId: string
  readonly host: string
  readonly port: number
  readonly keyType: string
  readonly fingerprint: string
}

export interface RemoteSshConnectOptions {
  readonly transport: RemoteTransportKind
  readonly wispUrl?: string
  readonly host: string
  readonly port?: number
  readonly username: string
  readonly authMethod: RemoteAuthMethod
  readonly password?: string
  readonly privateKeyPem?: string
  readonly passphrase?: string
  readonly expectedFingerprint?: string
  readonly connectTimeoutMs?: number
  readonly checkModeTimeoutMs?: number
}

export interface RemoteSshConnectResult {
  readonly connId: number
  readonly hostKeyType: string
  readonly hostKeyFingerprint: string
}

export interface RemoteSshExecResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

export interface RemoteHttpRequestPayload {
  readonly fetchId: number
  readonly sessionId: number
  readonly method: string
  readonly url: string
  readonly headers: readonly (readonly [string, string])[]
  readonly body?: Uint8Array
  readonly redirect?: 'follow' | 'manual' | 'error'
}

export interface RemoteHttpResponseHeaders {
  readonly status: number
  readonly statusText: string
  readonly url: string
  readonly headers: readonly (readonly [string, string])[]
}

/** Minimal WebSocket shape consumed by upstream `@deepseek-ai/dsh-client-connection`. */
export interface RemoteConnectionWebSocketEventMap {
  readonly open: object
  readonly error: object
  readonly close: { readonly code?: number; readonly reason?: string }
  readonly message: { readonly data: unknown }
}

export interface RemoteConnectionWebSocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener<K extends keyof RemoteConnectionWebSocketEventMap>(
    event: K,
    listener: (event: RemoteConnectionWebSocketEventMap[K]) => void,
    options?: { readonly once?: boolean },
  ): void
  removeEventListener<K extends keyof RemoteConnectionWebSocketEventMap>(
    event: K,
    listener: (event: RemoteConnectionWebSocketEventMap[K]) => void,
  ): void
}

export interface RemoteRpcRequest {
  readonly kind: 'req'
  readonly id: number
  readonly op: string
  readonly payload?: unknown
}

export type RemoteRpcResponse =
  | { readonly kind: 'res'; readonly id: number; readonly ok: true; readonly result: unknown }
  | { readonly kind: 'res'; readonly id: number; readonly ok: false; readonly error: string }

export type RemoteWorkerEvent =
  | { readonly kind: 'evt'; readonly event: 'wasmProgress'; readonly loaded: number; readonly total: number }
  | { readonly kind: 'evt'; readonly event: 'sshCheckUrl'; readonly host: string; readonly banner: string; readonly url: string }
  | { readonly kind: 'evt'; readonly event: 'hostKeyVerify'; readonly info: RemoteHostKeyInfo }
  | { readonly kind: 'evt'; readonly event: 'httpHeaders'; readonly fetchId: number; readonly headers: RemoteHttpResponseHeaders }
  | { readonly kind: 'evt'; readonly event: 'httpChunk'; readonly fetchId: number; readonly chunk: Uint8Array }
  | { readonly kind: 'evt'; readonly event: 'httpDone'; readonly fetchId: number }
  | { readonly kind: 'evt'; readonly event: 'httpError'; readonly fetchId: number; readonly error: string }
  | { readonly kind: 'evt'; readonly event: 'wsOpen'; readonly wsId: number }
  | { readonly kind: 'evt'; readonly event: 'wsMessage'; readonly wsId: number; readonly data: string | Uint8Array; readonly isBinary: boolean }
  | { readonly kind: 'evt'; readonly event: 'wsClose'; readonly wsId: number; readonly code: number; readonly reason: string }
  | { readonly kind: 'evt'; readonly event: 'wsError'; readonly wsId: number; readonly error: string }

export type RemoteWorkerOutbound = RemoteRpcResponse | RemoteWorkerEvent
