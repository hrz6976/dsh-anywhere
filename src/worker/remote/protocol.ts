/**
 * Typed wire contract between the Dedicated Remote SSH Worker
 * (`src/worker/remote/worker.ts`) and the browser Page (`RemoteSshWorkerClient`).
 */
import type { RemoteAuthMethod } from '../../remote/types.ts'

export type RemoteTransportKind = 'wisp' | 'tailscale' | 'easytier'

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

export type RemoteWorkerOutbound = RemoteRpcResponse | RemoteWorkerEvent
