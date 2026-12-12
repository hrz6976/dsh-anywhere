/**
 * The VM's outbound `NetBackend`: one public egress plus optional private overlays.
 *
 * - **Egress** carries public traffic and is chosen by Settings → DSH Anywhere → Internet egress (Wisp, or a mesh exit node).
 *   It is a getter so the host can switch backends without restarting the VM.
 * - An **overlay** owns some names and addresses (Tailscale: MagicDNS names, `100.64.0.0/10`,
 *   `fd7a:115c:a1e0::/48`) and is consulted before the egress. Overlays attach and detach at
 *   runtime, so the VM never restarts when one is enabled.
 * - Addresses the egress handed out itself (Wisp's synthetic `198.18.0.0/15`) always stay on the
 *   egress, never on a later-attached overlay.
 */
import type { NetBackend, NetConnection, NetConnectionEvents } from 'unkernel/web'

type DatagramEvents = Parameters<NonNullable<NetBackend['udp']>>[1]
type DatagramSocket = ReturnType<NonNullable<NetBackend['udp']>>

export interface Overlay {
  /** The overlay's backend while it is connected, otherwise null. */
  backend(): NetBackend | null
  ownsName(name: string): boolean
  ownsAddress(address: string): boolean
}

function isEgressSyntheticAddress(address: string): boolean {
  const m = /^198\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(address)
  return m !== null && (Number(m[1]) === 18 || Number(m[1]) === 19)
}

function notFound(name: string, reason: string): Error & { code: string } {
  return Object.assign(new Error(`ENOTFOUND ${name}: ${reason}`), { code: 'ENOTFOUND' })
}

/** A backend that refuses everything, e.g. no Wisp server configured or an overlay that is down. */
export function unreachableBackend(reason: string): NetBackend {
  return {
    connect(_addr: { host: string; port: number }, ev: NetConnectionEvents): NetConnection {
      queueMicrotask(() => { ev.onClose(new Error(reason)) })
      return { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 }
    },
    udp(_addr: { host: string; port: number }, ev: DatagramEvents): DatagramSocket {
      queueMicrotask(() => { ev.onClose(new Error(reason)) })
      return { send() {}, close() {} }
    },
    async lookup(name: string): Promise<string[]> {
      throw notFound(name, reason)
    },
  }
}

export function routedBackend(options: { egress: () => NetBackend; overlays: readonly Overlay[] }): NetBackend {
  const { egress: currentEgress, overlays } = options

  // Each Wisp instance starts allocating at 198.18.0.1. Never reuse a guest
  // address after the relay changes, even if the guest has cached it.
  const byName = new Map<string, string>()
  const aliases = new Map<string, string>()
  let next = 1
  let previous: NetBackend | undefined
  const egress = () => {
    const backend = currentEgress()
    if (previous !== backend) {
      byName.clear()
      aliases.clear()
      previous = backend
    }
    return backend
  }
  const owner = (host: string): NetBackend | null => {
    const matches = overlays.filter(o => o.ownsName(host) || o.ownsAddress(host))
    if (matches.length > 1) return unreachableBackend('Ambiguous private network for ' + host)
    return matches.length ? matches[0]!.backend() ?? unreachableBackend('Network for ' + host + ' is not connected') : null
  }
  const route = (addr: { host: string; port: number }) => {
    if (!isEgressSyntheticAddress(addr.host)) return { backend: owner(addr.host) ?? egress(), addr }
    const backend = egress()
    const alias = aliases.get(addr.host)
    if (!alias || owner(alias)) return { backend: unreachableBackend('Stale synthetic address'), addr }
    return { backend, addr: { ...addr, host: alias } }
  }
  return {
    connect(addr, ev) {
      const target = route(addr)
      return target.backend.connect(target.addr, ev)
    },
    udp(addr, ev) {
      const target = route(addr)
      if (target.backend.udp) return target.backend.udp(target.addr, ev)
      return unreachableBackend('UDP is not supported on this route').udp!(addr, ev)
    },
    async lookup(name) {
      const overlay = owner(name)
      if (overlay) return overlay.lookup(name)
      const backend = egress()
      const addresses = await backend.lookup(name)
      if (addresses.length !== 1 || !isEgressSyntheticAddress(addresses[0]!)) return addresses
      if (backend !== egress()) throw notFound(name, 'egress changed')
      const cached = byName.get(name)
      if (cached) return [cached]
      if (next >= 131072) throw notFound(name, 'synthetic address pool exhausted')
      const ip = `198.${18 + (next >> 16)}.${(next >> 8) & 255}.${next & 255}`
      next++
      byName.set(name, ip)
      aliases.set(ip, name)
      return [ip]
    },
    close() {
      previous?.close?.()
    },
  }
}
