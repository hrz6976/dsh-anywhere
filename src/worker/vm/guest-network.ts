import { wispBackend } from '#unkernel/core/net-wisp.ts'
import type { NetBackend } from 'unkernel/web'
import type { NetworkBackendKind } from '../../shared/protocol.ts'
import { TailscaleWorkerClient } from '../tailscale/client.ts'
import { EasyTierWorkerClient } from '../easytier/client.ts'
import { ipv4InCidr } from '../easytier/protocol.ts'
import { isTailnetHost, isTailscaleIp } from '../net/address.ts'
import { routedBackend, unreachableBackend, type Overlay } from '../net/routed-backend.ts'
import { createTailscaleNetBackend } from './tailscale-net.ts'
import { createEasyTierNetBackend } from './easytier-net.ts'

export interface GuestTailscalePortMessage {
  readonly t: 'dsh-tailscale-port'
  readonly port: MessagePort | null
}

export interface GuestEasyTierPortMessage {
  readonly t: 'dsh-easytier-port'
  readonly port: MessagePort | null
}

export interface GuestNetBackendMessage {
  readonly t: 'dsh-net-backend'
  readonly wispUrl: string
  readonly cidr: string | null
  readonly backend: NetworkBackendKind
}

let tailscale: { client: TailscaleWorkerClient; backend: NetBackend } | null = null
let easytier: { client: EasyTierWorkerClient; backend: NetBackend } | null = null
let egressKind: NetworkBackendKind = 'wisp'
let wispUrl = ''
let wisp: NetBackend | null = null
let savedCidr: string | null = null

function setTailscalePort(port: MessagePort | null): void {
  tailscale?.backend.close?.()
  if (port === null) {
    tailscale = null
    return
  }
  const client = new TailscaleWorkerClient(port)
  tailscale = { client, backend: createTailscaleNetBackend(client) }
}

function setEasyTierPort(port: MessagePort | null): void {
  easytier?.backend.close?.()
  if (port === null) {
    easytier = null
    return
  }
  const client = new EasyTierWorkerClient(port)
  easytier = { client, backend: createEasyTierNetBackend(client) }
}

function egress(): NetBackend {
  if (egressKind === 'tailscale') {
    const status = tailscale?.client.status
    if (status?.ipnState === 'Running' && Boolean(status.config.exitNodeId) && tailscale) return tailscale.backend
    return unreachableBackend('Tailscale exit node unavailable')
  }
  if (egressKind === 'easytier') {
    const status = easytier?.client.status
    if (status?.running && (status.config.exitNodes?.length ?? 0) > 0 && easytier) return easytier.backend
    return unreachableBackend('EasyTier exit node unavailable')
  }
  if (egressKind !== 'wisp' || !wispUrl) return unreachableBackend('No Wisp proxy is configured (Settings → Network → Internet egress)')
  return wisp ??= wispBackend([wispUrl])
}

const tailscaleOverlay: Overlay = {
  backend: () => tailscale?.client.status?.ipnState === 'Running' ? tailscale.backend : null,
  ownsName: name => isTailnetHost(name, tailscale?.client.status?.netMap ?? null),
  ownsAddress: isTailscaleIp,
}

const easytierOverlay: Overlay = {
  backend: () => easytier?.client.status?.running ? easytier.backend : null,
  ownsName: () => false,
  ownsAddress: (address) => {
    const status = easytier?.client.status
    const cidr = status ? status.config.ipv4 || status.ipv4 : savedCidr
    return cidr !== null && ipv4InCidr(address, cidr)
  },
}

/** Linux and Edge each run this router in their own worker. */
export function configureGuestNetwork(data: unknown, attachTunnel?: (client: EasyTierWorkerClient | null) => void): boolean {
  if (!data || typeof data !== 'object' || !('t' in data)) return false
  const msg = data as GuestTailscalePortMessage | GuestEasyTierPortMessage | GuestNetBackendMessage
  switch (msg.t) {
    case 'dsh-tailscale-port': setTailscalePort(msg.port); return true
    case 'dsh-easytier-port':
      setEasyTierPort(msg.port)
      attachTunnel?.(easytier?.client ?? null)
      return true
    case 'dsh-net-backend':
      savedCidr = msg.cidr
      if (egressKind !== msg.backend || wispUrl !== msg.wispUrl) {
        wisp?.close?.()
        wisp = null
        wispUrl = msg.wispUrl
        egressKind = msg.backend
      }
      return true
    default: return false
  }
}

export function guestNetwork() {
  return routedBackend({ egress, overlays: [tailscaleOverlay, easytierOverlay] })
}
