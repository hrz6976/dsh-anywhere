/**
 * Typed MessagePort wire contract between the Dedicated EasyTier Worker
 * (`src/worker/easytier/worker.ts`) and its clients (Page, local Host Worker,
 * `unkernel` VM Worker, and Remote SSH Worker), plus pure config/CIDR helpers.
 */

export const DEFAULT_EASYTIER_RELAY = 'wss://web.dpsk.dev/_relay/easytier'
export const EASYTIER_JSPI_ERROR = 'EasyTier requires WebAssembly JSPI. Reload the page to check browser support.'

export interface EasyTierNodeConfig {
  readonly networkName?: string
  readonly networkSecret?: string
  /** Custom WebSocket relay URLs. Empty uses the shared relay. */
  readonly peers?: readonly string[]
  /** Static virtual IPv4 CIDR (e.g. `10.144.144.10/24`). Empty/omitted uses DHCP. */
  readonly ipv4?: string
  /** Optional exit-node IPv4 addresses on the mesh for public egress. */
  readonly exitNodes?: readonly string[]
  readonly hostname?: string
  readonly encryption?: boolean
}

export type EasyTierStartOptions = Partial<EasyTierNodeConfig>

export type EasyTierWorkerPhase =
  | 'idle'
  | 'loading-wasm'
  | 'unsupported'
  | 'locked-by-other-tab'
  | 'starting'
  | 'running'
  | 'error'

export interface EasyTierStatus {
  readonly phase: EasyTierWorkerPhase
  readonly running: boolean
  readonly connections: number
  readonly peerCount: number
  /** Active virtual IPv4 CIDR (static or DHCP-assigned), if known. */
  readonly ipv4: string | null
  readonly config: EasyTierNodeConfig
  readonly error: string | null
}

/** Cumulative application bytes routed through an exit since the node started. */
export interface EasyTierMetrics {
  readonly sampledAt: number
  readonly linkLatencyMs: number | null
  readonly exitIp: string | null
  readonly txBytes: number
  readonly rxBytes: number
}

export interface EasyTierExitCheck {
  readonly exitIp: string
  readonly latencyMs: number | null
  readonly result: 'ok' | 'dns' | 'http' | 'failed'
}

/** Direct Worker message to attach a new MessagePort client. */
export interface EasyTierAttachPortMessage {
  readonly t: 'easytier-attach-port'
  readonly port: MessagePort
}

export interface EasyTierRpcRequest {
  readonly kind: 'req'
  readonly id: number
  readonly op: string
  readonly payload?: unknown
}

export type EasyTierRpcResponse =
  | { readonly kind: 'res'; readonly id: number; readonly ok: true; readonly result: unknown }
  | { readonly kind: 'res'; readonly id: number; readonly ok: false; readonly error: string }

export type EasyTierWorkerEvent =
  | { readonly kind: 'evt'; readonly event: 'packets'; readonly packets: Uint8Array[] }
  | { readonly kind: 'evt'; readonly event: 'status'; readonly status: EasyTierStatus }
  | { readonly kind: 'evt'; readonly event: 'coreEvent'; readonly coreKind: string; readonly message: string }
  | { readonly kind: 'evt'; readonly event: 'wasmProgress'; readonly loaded: number; readonly total: number }
  | { readonly kind: 'evt'; readonly event: 'tcpConnect'; readonly streamId: number }
  | { readonly kind: 'evt'; readonly event: 'tcpData'; readonly streamId: number; readonly data: Uint8Array }
  | { readonly kind: 'evt'; readonly event: 'tcpEnd'; readonly streamId: number }
  | { readonly kind: 'evt'; readonly event: 'tcpDrain'; readonly streamId: number; readonly buffered: number }
  | { readonly kind: 'evt'; readonly event: 'tcpClose'; readonly streamId: number; readonly error: string | null }
  | { readonly kind: 'evt'; readonly event: 'udpMessage'; readonly flowId: number; readonly data: Uint8Array }
  | { readonly kind: 'evt'; readonly event: 'udpClose'; readonly flowId: number; readonly error: string | null }

export type EasyTierWorkerOutbound = EasyTierRpcResponse | EasyTierWorkerEvent

export const EASYTIER_LOCK_NAME = 'dsh-browser-easytier-node'
export const EASYTIER_DB_NAME = 'dsh-browser-easytier-v1'

export function isEasyTierAttachPortMessage(data: unknown): data is EasyTierAttachPortMessage {
  return data !== null
    && typeof data === 'object'
    && (data as Partial<EasyTierAttachPortMessage>).t === 'easytier-attach-port'
    && (data as Partial<EasyTierAttachPortMessage>).port instanceof MessagePort
}

export function isValidIpv4Address(value: string): boolean {
  const parts = value.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false
    const n = Number(part)
    return n >= 0 && n <= 255
  })
}

export function isValidIpv4Cidr(value: string): boolean {
  const slash = value.lastIndexOf('/')
  if (slash <= 0) return false
  const ip = value.slice(0, slash)
  const prefixText = value.slice(slash + 1)
  if (!/^\d{1,2}$/.test(prefixText)) return false
  const prefix = Number(prefixText)
  return isValidIpv4Address(ip) && prefix >= 0 && prefix <= 32
}

export function parseIpv4Uint32(ip: string): number | null {
  if (!isValidIpv4Address(ip)) return null
  const [a, b, c, d] = ip.split('.').map(Number) as [number, number, number, number]
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0)
}

/** Whether `ip` (dotted IPv4) lies inside `cidr` (e.g. `10.144.144.10/24`). */
export function ipv4InCidr(ip: string, cidr: string): boolean {
  if (!isValidIpv4Cidr(cidr)) return false
  const ipNum = parseIpv4Uint32(ip)
  if (ipNum === null) return false
  const slash = cidr.lastIndexOf('/')
  const netNum = parseIpv4Uint32(cidr.slice(0, slash))
  if (netNum === null) return false
  const prefix = Number(cidr.slice(slash + 1))
  if (prefix === 0) return true
  const mask = (0xffff_ffff << (32 - prefix)) >>> 0
  return ((ipNum & mask) >>> 0) === ((netNum & mask) >>> 0)
}

/** Validate and normalize one or more WebSocket peer URLs (`ws://` or `wss://`). */
export function normalizeEasyTierPeers(input: string | readonly string[] | undefined): string[] {
  const rawList = typeof input === 'string'
    ? input.split(/[\s,]+/)
    : (input ?? [])
  const out: string[] = []
  for (const raw of rawList) {
    const trimmed = raw.trim()
    if (trimmed === '') continue
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new Error(`Invalid EasyTier peer URL: "${trimmed}"`)
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      throw new Error(`EasyTier browser peers must use wss:// or ws:// (got "${parsed.protocol}")`)
    }
    const href = parsed.toString()
    if (!out.includes(href)) out.push(href)
  }
  return out
}

/** Validate and normalize optional exit-node IPv4 addresses. */
export function normalizeEasyTierExitNodes(input: string | readonly string[] | undefined): string[] {
  const rawList = typeof input === 'string'
    ? input.split(/[\s,]+/)
    : (input ?? [])
  const out: string[] = []
  for (const raw of rawList) {
    const trimmed = raw.trim()
    if (trimmed === '') continue
    if (!isValidIpv4Address(trimmed)) {
      throw new Error(`Invalid EasyTier exit node IPv4 address: "${trimmed}"`)
    }
    if (!out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

/** Encode an EasyTier browser instance configuration to TOML for `easytier_instance_create`. */
export function encodeEasyTierToml(config: EasyTierNodeConfig & { readonly instanceId: string }): string {
  const instanceId = config.instanceId.trim()
  if (instanceId === '') throw new Error('EasyTier instanceId is required')
  const networkName = (config.networkName ?? '').trim()
  if (networkName === '') throw new Error('EasyTier network name is required')
  const networkSecret = config.networkSecret ?? ''
  const peers = normalizeEasyTierPeers(config.peers)
  if (peers.length === 0) peers.push(DEFAULT_EASYTIER_RELAY)
  if (peers.includes(DEFAULT_EASYTIER_RELAY) && !networkSecret.trim()) {
    throw new Error('The shared EasyTier relay requires a network secret')
  }
  const hostname = (config.hostname ?? '').trim() || 'dsh-browser'
  const ipv4 = (config.ipv4 ?? '').trim()
  if (ipv4 !== '' && !isValidIpv4Cidr(ipv4)) {
    throw new Error(`EasyTier virtual IPv4 must be CIDR notation (e.g. 10.144.144.10/24), got "${ipv4}"`)
  }
  const exitNodes = normalizeEasyTierExitNodes(config.exitNodes)

  const lines = [
    `instance_id = ${JSON.stringify(instanceId)}`,
    `instance_name = ${JSON.stringify(hostname)}`,
    `hostname = ${JSON.stringify(hostname)}`,
  ]
  if (ipv4 !== '') {
    lines.push(`ipv4 = ${JSON.stringify(ipv4)}`)
  } else {
    lines.push('dhcp = true')
  }
  lines.push('listeners = []')
  if (exitNodes.length > 0) {
    lines.push(`exit_nodes = [${exitNodes.map(ip => JSON.stringify(ip)).join(', ')}]`)
  }
  lines.push('')
  lines.push('[network_identity]')
  lines.push(`network_name = ${JSON.stringify(networkName)}`)
  lines.push(`network_secret = ${JSON.stringify(networkSecret)}`)
  for (const peer of peers) {
    lines.push('')
    lines.push('[[peer]]')
    lines.push(`uri = ${JSON.stringify(peer)}`)
  }
  lines.push('')
  lines.push('[flags]')
  lines.push('no_tun = true')
  lines.push('use_smoltcp = true')
  lines.push('disable_p2p = true')
  lines.push(`enable_encryption = ${config.encryption !== false ? 'true' : 'false'}`)
  lines.push('bind_device = false')
  lines.push('')
  return lines.join('\n')
}
