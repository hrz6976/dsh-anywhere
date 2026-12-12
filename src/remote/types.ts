/**
 * Shared types and active-host persistence for Remote Server Backends (`dsh-go` model).
 */
export type RemoteTransportKind = 'wisp' | 'tailscale' | 'easytier'
export type RemoteAuthMethod = 'tailscale' | 'password' | 'privateKey'
export type RemoteDshMode = 'managed' | 'attachOnly'

export interface RemoteHostConfig {
  readonly id: string
  readonly label: string
  readonly transport: RemoteTransportKind
  readonly wispUrl?: string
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

export const REMOTE_DB_NAME = 'dsh-browser-remote-v1'

export type ActiveHostRef =
  | { readonly kind: 'local' }
  | { readonly kind: 'remote'; readonly hostId: string }

export const ACTIVE_HOST_STORAGE_KEY = 'dsh-browser:active-host'

export function readActiveHostRef(
  storage: (Pick<Storage, 'getItem'> & Partial<Pick<Storage, 'removeItem'>>) | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined,
  search: string = typeof location !== 'undefined' ? location.search : '',
): ActiveHostRef {
  // Emergency escape hatch: `?host=local` always forces Local Mode and clears the broken remote pin.
  try {
    const params = new URLSearchParams(search)
    if (params.get('host') === 'local') {
      storage?.removeItem?.(ACTIVE_HOST_STORAGE_KEY)
      return { kind: 'local' }
    }
  } catch { /* ignore */ }

  if (!storage) return { kind: 'local' }
  try {
    const raw = storage.getItem(ACTIVE_HOST_STORAGE_KEY)
    if (!raw || raw === 'local') return { kind: 'local' }
    if (raw.startsWith('remote:')) {
      const hostId = raw.slice('remote:'.length).trim()
      if (hostId !== '') return { kind: 'remote', hostId }
    }
  } catch { /* ignore */ }
  return { kind: 'local' }
}

export function writeActiveHostRef(
  ref: ActiveHostRef,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined,
): void {
  if (!storage) return
  try {
    if (ref.kind === 'local') storage.removeItem(ACTIVE_HOST_STORAGE_KEY)
    else storage.setItem(ACTIVE_HOST_STORAGE_KEY, `remote:${ref.hostId}`)
  } catch { /* ignore */ }
}

export interface RemoteDshEndpoint {
  readonly port: number
  readonly token: string
  readonly pid?: number
  readonly reused: boolean
  readonly home?: string
  readonly dshPath?: string
  /** Loopback Host authority accepted by `dsh web`'s security fence (`127.0.0.1:<port>`). */
  readonly authority: string
}

export type RemoteLinkPhase =
  | 'idle'
  | 'tailscaleStarting'
  | 'connecting'
  | 'verifyHostKey'
  | 'startDsh'
  | 'tunnel'
  | 'login'
  | 'connected'
  | 'reconnecting'
  | 'failed'

export interface RemoteLinkStatus {
  readonly phase: RemoteLinkPhase
  readonly hostId: string
  readonly hostLabel: string
  readonly detail: string
  readonly error: string | null
  readonly sharedInstanceConflict: boolean
  readonly hostKeyType: string | null
  readonly hostKeyFingerprint: string | null
  readonly endpoint: RemoteDshEndpoint | null
}
