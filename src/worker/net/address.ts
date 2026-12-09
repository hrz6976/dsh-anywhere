/**
 * Host classification shared by the fetch overlay, the VM router and the remote SSH worker.
 * These are facts about addresses, not about any one transport.
 */
import type { TailscaleNetMap } from '../tailscale/protocol.ts'

function bare(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '')
}

/** Loopback names (`localhost`, `*.localhost`) and addresses (`127.0.0.0/8`, `::1`). */
export function isLoopbackHost(hostname: string): boolean {
  const h = bare(hostname)
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1') return true
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (!ipv4) return false
  return Number(ipv4[1]) === 127
}

/** Tailscale's CGNAT range (`100.64.0.0/10`) or ULA prefix (`fd7a:115c:a1e0::/48`). */
export function isTailscaleIp(hostname: string): boolean {
  const h = bare(hostname)
  if (h.startsWith('fd7a:115c:a1e0:')) return true
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (!ipv4) return false
  const a = Number(ipv4[1])
  const b = Number(ipv4[2])
  return a === 100 && b >= 64 && b <= 127
}

/** A Tailscale address, `*.ts.net` name, or a peer's MagicDNS / host name from the netmap. */
export function isTailnetHost(hostname: string, netMap: TailscaleNetMap | null): boolean {
  const h = bare(hostname).replace(/\.$/, '')
  if (h === '') return false
  if (isTailscaleIp(h)) return true
  if (h.endsWith('.ts.net')) return true
  if (netMap !== null) {
    for (const peer of netMap.peers) {
      const dns = peer.name.toLowerCase().replace(/\.$/, '')
      const short = dns.split('.')[0] ?? ''
      const host = peer.hostName.toLowerCase()
      if (h === dns || (short !== '' && h === short) || (host !== '' && h === host)) return true
    }
  }
  return false
}

/** Whether a dial target is already an IP literal, so it needs no DNS resolution. */
export function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')
}

export function formatHostPort(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${String(port)}` : `${host}:${String(port)}`
}
