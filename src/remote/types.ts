export type RemoteTransportKind = 'auto' | 'tailscale' | 'easytier'
export type RemoteAuthMethod = 'tailscale' | 'password' | 'privateKey'

export interface RemoteHostConfig {
  readonly id: string
  readonly label: string
  readonly transport: RemoteTransportKind
  readonly host: string
  readonly port: number
  readonly username: string
  readonly authMethod: RemoteAuthMethod
  readonly workingDirectory?: string
  readonly hostKeyType?: string
  readonly hostKeyFingerprint?: string
}

export interface RemoteHostSecret {
  readonly password?: string
  readonly privateKeyPem?: string
  readonly passphrase?: string
}

export const REMOTE_DB_NAME = 'dsh-browser-remote-v1'
