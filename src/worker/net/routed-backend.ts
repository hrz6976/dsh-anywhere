/**
 * The VM's outbound `NetBackend`: one public egress plus optional private overlays.
 *
 * - **Egress** carries public traffic: Wisp by default.
 * - An **overlay** owns some names and addresses (Tailscale: MagicDNS names, `100.64.0.0/10`,
 *   `fd7a:115c:a1e0::/48`) and, while it offers an exit (a Tailscale Exit Node), all other traffic too.
 *
 * Overlays can come and go at runtime (their `backend()` returns null while disconnected), so the
 * VM never restarts when one is enabled. Addresses the egress handed out itself (Wisp's synthetic
 * `198.18.0.0/15`) always stay on the egress, even if an overlay starts offering an exit later.
 */
import type { NetBackend, NetConnection, NetConnectionEvents } from 'unkernel/web'

type DatagramEvents = Parameters<NonNullable<NetBackend['udp']>>[1]
type DatagramSocket = ReturnType<NonNullable<NetBackend['udp']>>

export interface Overlay {
  /** The overlay's backend while it is connected, otherwise null. */
  backend(): NetBackend | null
  ownsName(name: string): boolean
  ownsAddress(address: string): boolean
  /** Whether the overlay currently carries public traffic as well (e.g. an Exit Node is selected). */
  isEgress(): boolean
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

export function routedBackend(options: { egress: NetBackend; overlays: readonly Overlay[] }): NetBackend {
  const { egress, overlays } = options

  const forAddress = (host: string): NetBackend => {
    if (isEgressSyntheticAddress(host)) return egress
    for (const overlay of overlays) {
      if (overlay.ownsAddress(host)) return overlay.backend() ?? unreachableBackend(`overlay for ${host} is not connected`)
    }
    for (const overlay of overlays) {
      const backend = overlay.isEgress() ? overlay.backend() : null
      if (backend !== null) return backend
    }
    return egress
  }

  return {
    connect: (addr, ev) => forAddress(addr.host).connect(addr, ev),
    udp(addr, ev) {
      const backend = forAddress(addr.host)
      if (backend.udp) return backend.udp(addr, ev)
      return unreachableBackend('UDP is not supported on this route').udp!(addr, ev)
    },
    lookup(name) {
      for (const overlay of overlays) {
        const backend = overlay.backend()
        if (backend !== null && (overlay.ownsName(name) || overlay.isEgress())) return backend.lookup(name)
      }
      return egress.lookup(name)
    },
    close() {
      egress.close?.()
    },
  }
}
