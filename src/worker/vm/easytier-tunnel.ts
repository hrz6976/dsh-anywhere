import { RemoteTunnel } from '#unkernel/core/net-tunnel.ts'
import type { EasyTierWorkerClient } from '../easytier/client.ts'
import type { EasyTierStatus } from '../easytier/protocol.ts'

/** Only the Linux VM owns the IP tunnel. SSH and Edge use the socket API. */
export class EasyTierTunnel extends RemoteTunnel {
  private client: EasyTierWorkerClient | null = null
  private unsubscribe?: () => void
  private cidr: string | null = null

  constructor() {
    super(packets => {
      void this.client?.sendPackets(packets).catch(error => console.warn('EasyTier packet send failed', error))
    })
  }

  // Leave short names (including MagicDNS) with the existing DNS router.
  override resolve(_name: string): undefined { return undefined }

  override routesIPv4(dst: number): boolean {
    // Let the socket router handle Tailscale (100.64/10) and synthetic Wisp IPs (198.18/15).
    if ((dst >>> 22) === (0x64400000 >>> 22) || (dst >>> 17) === (0xc6120000 >>> 17)) return false
    return super.routesIPv4(dst)
  }

  readonly attach = (client: EasyTierWorkerClient | null): void => {
    this.unsubscribe?.()
    this.client = client
    this.update(client?.status ?? null)
    if (!client) return
    this.unsubscribe = client.onEvent(evt => {
      if (evt.event === 'status') this.update(evt.status)
      if (evt.event === 'packets' && this.ipv4) this.deliver(evt.packets)
    })
    void client.attachTunnel().catch(error => console.warn('EasyTier tunnel attach failed', error))
  }

  private update(status: EasyTierStatus | null): void {
    // Retain the last subnet while disconnected so private traffic cannot fall through to Wisp.
    this.cidr = status?.ipv4 || status?.config.ipv4 || this.cidr
    const active = status?.running && status.peerCount > 0 ? status.ipv4 : null
    this.configure({
      ipv4: active?.split('/')[0] ?? '',
      claims: this.cidr ? [this.cidr] : [],
      routes: active ? [active] : [],
      names: {}, suffixes: [], known: true, mtu: 1280,
    })
  }
}
