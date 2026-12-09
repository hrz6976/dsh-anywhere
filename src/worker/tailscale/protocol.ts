/**
 * Typed MessagePort wire contract between the Dedicated Tailscale Worker
 * (`src/worker/tailscale/worker.ts`) and its clients (Page, local Host Worker,
 * and unkernel VM Worker).
 */

export type TailscaleIpnState =
  | 'NoState'
  | 'InUseOtherUser'
  | 'NeedsLogin'
  | 'NeedsMachineAuth'
  | 'Stopped'
  | 'Starting'
  | 'Running'

export interface TailscaleSelfInfo {
  readonly id: string
  readonly name: string
  readonly hostName: string
  readonly addresses: readonly string[]
  readonly machineKey: string
  readonly nodeKey: string
  readonly machineStatus: string
}

export interface TailscalePeerInfo {
  readonly id: string
  readonly name: string
  readonly hostName: string
  readonly os: string
  readonly addresses: readonly string[]
  readonly machineKey: string
  readonly nodeKey: string
  readonly online?: boolean
  readonly tailscaleSSHEnabled: boolean
  readonly exitNodeOption: boolean
  readonly exitNodeActive: boolean
}

export interface TailscaleNetMap {
  readonly self: TailscaleSelfInfo
  readonly peers: readonly TailscalePeerInfo[]
  readonly lockedOut: boolean
}

export interface TailscaleNodeConfig {
  readonly controlURL?: string
  readonly hostname?: string
  readonly ephemeral?: boolean
  readonly exitNodeId?: string
  readonly routeAll?: boolean
  /** Explicit opt-in: route CORS-blocked public browser fetches through the selected Exit Node. */
  readonly routeBrowserFetchThroughExitNode?: boolean
}

/** Options for starting the node. `authKey` is used once for registration and never persisted. */
export interface TailscaleStartOptions extends Partial<TailscaleNodeConfig> {
  readonly authKey?: string
}

export type TailscaleWorkerPhase =
  | 'idle'
  | 'loading-wasm'
  | 'locked-by-other-tab'
  | 'running'
  | 'error'

export interface TailscaleStatus {
  readonly phase: TailscaleWorkerPhase
  readonly ipnState: TailscaleIpnState
  readonly netMap: TailscaleNetMap | null
  readonly authUrl: string | null
  readonly config: TailscaleNodeConfig
  readonly error: string | null
}

export type RemoteAuthMethod = 'tailscale' | 'password' | 'privateKey'
export type RemoteDshMode = 'managed' | 'attachOnly'

export interface RemoteHostConfig {
  readonly id: string
  readonly label: string
  readonly host: string
  readonly port: number
  readonly username: string
  readonly authMethod: RemoteAuthMethod
  readonly mode: RemoteDshMode
  readonly launchCommand?: string
  readonly remotePort?: number
  readonly workingDirectory?: string
  readonly hostKeyType?: string
  readonly hostKeyFingerprint?: string
}

export interface RemoteHostSecret {
  readonly password?: string
  readonly privateKeyPem?: string
  readonly passphrase?: string
  readonly attachToken?: string
}

export interface TailscaleHostKeyInfo {
  readonly requestId: string
  readonly host: string
  readonly port: number
  readonly keyType: string
  readonly fingerprint: string
}

export interface TailscaleSshConnectOptions {
  readonly hostId?: string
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

export interface TailscaleSshConnectResult {
  readonly connId: number
  readonly hostKeyType: string
  readonly hostKeyFingerprint: string
}

export interface TailscaleSshExecResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

export interface TailscaleHttpRequestPayload {
  readonly fetchId: number
  readonly sessionId: number
  readonly method: string
  readonly url: string
  readonly headers: readonly (readonly [string, string])[]
  readonly body?: Uint8Array
  readonly redirect?: 'follow' | 'manual' | 'error'
}

export interface TailscaleHttpResponseHeaders {
  readonly status: number
  readonly statusText: string
  readonly url: string
  readonly headers: readonly (readonly [string, string])[]
}

/** Direct Worker message to attach a new MessagePort client. */
export interface TailscaleAttachPortMessage {
  readonly t: 'tailscale-attach-port'
  readonly port: MessagePort
}

export interface TailscaleRpcRequest {
  readonly kind: 'req'
  readonly id: number
  readonly op: string
  readonly payload?: unknown
}

export type TailscaleRpcResponse =
  | { readonly kind: 'res'; readonly id: number; readonly ok: true; readonly result: unknown }
  | { readonly kind: 'res'; readonly id: number; readonly ok: false; readonly error: string }

export type TailscaleWorkerEvent =
  | { readonly kind: 'evt'; readonly event: 'status'; readonly status: TailscaleStatus }
  | { readonly kind: 'evt'; readonly event: 'state'; readonly state: TailscaleIpnState }
  | { readonly kind: 'evt'; readonly event: 'netmap'; readonly netMap: TailscaleNetMap }
  | { readonly kind: 'evt'; readonly event: 'authUrl'; readonly url: string }
  | { readonly kind: 'evt'; readonly event: 'sshCheckUrl'; readonly host: string; readonly banner: string; readonly url: string }
  | { readonly kind: 'evt'; readonly event: 'hostKeyVerify'; readonly info: TailscaleHostKeyInfo }
  | { readonly kind: 'evt'; readonly event: 'wasmProgress'; readonly loaded: number; readonly total: number }
  | { readonly kind: 'evt'; readonly event: 'httpHeaders'; readonly fetchId: number; readonly headers: TailscaleHttpResponseHeaders }
  | { readonly kind: 'evt'; readonly event: 'httpChunk'; readonly fetchId: number; readonly chunk: Uint8Array }
  | { readonly kind: 'evt'; readonly event: 'httpDone'; readonly fetchId: number }
  | { readonly kind: 'evt'; readonly event: 'httpError'; readonly fetchId: number; readonly error: string }
  | { readonly kind: 'evt'; readonly event: 'wsOpen'; readonly wsId: number }
  | { readonly kind: 'evt'; readonly event: 'wsMessage'; readonly wsId: number; readonly data: string | Uint8Array; readonly isBinary: boolean }
  | { readonly kind: 'evt'; readonly event: 'wsClose'; readonly wsId: number; readonly code: number; readonly reason: string }
  | { readonly kind: 'evt'; readonly event: 'wsError'; readonly wsId: number; readonly error: string }
  | { readonly kind: 'evt'; readonly event: 'tcpConnect'; readonly streamId: number }
  | { readonly kind: 'evt'; readonly event: 'tcpData'; readonly streamId: number; readonly data: Uint8Array }
  | { readonly kind: 'evt'; readonly event: 'tcpEnd'; readonly streamId: number }
  | { readonly kind: 'evt'; readonly event: 'tcpDrain'; readonly streamId: number; readonly buffered: number }
  | { readonly kind: 'evt'; readonly event: 'tcpClose'; readonly streamId: number; readonly error: string | null }
  | { readonly kind: 'evt'; readonly event: 'udpMessage'; readonly flowId: number; readonly data: Uint8Array }
  | { readonly kind: 'evt'; readonly event: 'udpClose'; readonly flowId: number; readonly error: string | null }

export type TailscaleWorkerOutbound = TailscaleRpcResponse | TailscaleWorkerEvent

export const TAILSCALE_LOCK_NAME = 'dsh-browser-tailscale-node'
export const TAILSCALE_DB_NAME = 'dsh-browser-tailscale-v1'
