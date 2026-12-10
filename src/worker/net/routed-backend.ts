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

  const forAddress = (host: string): NetBackend => {
    if (isEgressSyntheticAddress(host)) return currentEgress()
    for (const overlay of overlays) {
      if (overlay.ownsAddress(host)) return overlay.backend() ?? unreachableBackend(`overlay for ${host} is not connected`)
    }
    return currentEgress()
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
        if (backend !== null && overlay.ownsName(name)) return backend.lookup(name)
      }
      return currentEgress().lookup(name)
    },
    close() {
      currentEgress().close?.()
    },
  }
}
