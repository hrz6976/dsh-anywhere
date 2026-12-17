import { parseIpv4Uint32, type EasyTierExitCheck, type EasyTierMetrics } from './protocol.ts'
import type { EasyTierWasmRuntime, EasyTierTcpStreamHandle } from './runtime.ts'

// Use the same public destination for route selection and the HTTP check.
// A TCP handshake alone can succeed at the gateway even if forwarding fails.
const TARGET = '1.1.1.1'

async function checkHttp(stream: EasyTierTcpStreamHandle): Promise<boolean> {
  const head = new TextEncoder().encode(`HEAD / HTTP/1.1\r\nHost: ${TARGET}\r\nConnection: close\r\n\r\n`)
  for (let offset = 0; offset < head.length;) {
    const n = await stream.write(head.subarray(offset))
    if (!n) return false
    offset += n
  }
  let status = ''
  while (status.length < 12) {
    const { data } = await stream.read(128)
    if (!data.length) return false
    status += new TextDecoder().decode(data)
  }
  return /^HTTP\/1\.[01] [23]\d\d/.test(status)
}

async function httpReachable(rt: EasyTierWasmRuntime): Promise<boolean> {
  const stream = await rt.connectTcp(TARGET, 80, 4000)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      checkHttp(stream),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 4000) }),
    ])
  } finally {
    clearTimeout(timer)
    await stream.close().catch(() => {})
  }
}

function checksum(view: DataView, start: number, end: number): number {
  let sum = 0
  for (let i = start; i < end; i += 2) sum += view.getUint16(i)
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16)
  return ~sum & 0xffff
}

// One ICMP echo through the packet tunnel. Never intercept a VM ping, even
// when it targets the same exit at the same time.
function echoPacket(src: string, dst: string): Uint8Array {
  const packet = new Uint8Array(36)
  const view = new DataView(packet.buffer)
  packet[0] = 0x45
  view.setUint16(2, packet.length)
  packet[8] = 64
  packet[9] = 1
  view.setUint32(12, parseIpv4Uint32(src)!)
  view.setUint32(16, parseIpv4Uint32(dst)!)
  view.setUint16(10, checksum(view, 0, 20))
  packet[20] = 8
  crypto.getRandomValues(packet.subarray(24)) // identifier, sequence and nonce
  view.setUint16(22, checksum(view, 20, packet.length))
  return packet
}

export class EasyTierMonitor {
  readonly traffic = { txBytes: 0, rxBytes: 0 }
  private pending?: Promise<EasyTierExitCheck | null>
  private echo?: { packet: Uint8Array; finish: (received: boolean) => void }

  constructor(private readonly rt: EasyTierWasmRuntime, private readonly hasExit: boolean) {}

  async sample(): Promise<EasyTierMetrics> {
    const linkLatencyMs = await this.rt.linkLatencyMs()
    const exitIp = this.hasExit ? await this.rt.exitFor(TARGET) : null
    return { linkLatencyMs, exitIp, sampledAt: performance.now(), ...this.traffic }
  }

  // Classify once per socket. Mesh traffic and our own diagnostics bypass these counters.
  async trafficFor(ipv4: string) {
    if (this.hasExit && await this.rt.exitFor(ipv4).catch(() => null)) return this.traffic
  }

  receive(reply: Uint8Array): boolean {
    if (!this.echo) return false
    const { packet, finish } = this.echo
    if (reply.length !== packet.length || reply[0] !== 0x45 || reply[9] !== 1 ||
        reply[20] !== 0 || reply[21] !== 0 ||
        !packet.subarray(12, 16).every((b, i) => reply[16 + i] === b) ||
        !packet.subarray(16, 20).every((b, i) => reply[12 + i] === b) ||
        !packet.subarray(24).every((b, i) => reply[24 + i] === b)) return false
    finish(true)
    return true
  }

  private ping(src: string, dst: string): Promise<number | null> {
    const packet = echoPacket(src, dst)
    return new Promise(resolve => {
      const started = performance.now()
      const finish = (received: boolean) => {
        if (this.echo?.packet !== packet) return
        clearTimeout(timer)
        this.echo = undefined
        resolve(received ? performance.now() - started : null)
      }
      const timer = setTimeout(() => finish(false), 2000)
      this.echo = { packet, finish }
      void this.rt.sendPackets([packet]).catch(() => finish(false))
    })
  }

  checkExit(cidr: string, lookup: (name: string) => Promise<string[]>) {
    return this.pending ??= this.check(cidr, lookup).finally(() => { this.pending = undefined })
  }

  private async check(cidr: string, lookup: (name: string) => Promise<string[]>): Promise<EasyTierExitCheck | null> {
    const exitIp = this.hasExit && await this.rt.exitFor(TARGET)
    if (!exitIp) return null
    const [latencyMs, dns, http] = await Promise.all([
      this.ping(cidr.split('/')[0]!, exitIp),
      lookup('example.com').then(ips => ips.length > 0, () => false),
      httpReachable(this.rt).catch(() => false),
    ])
    if (await this.rt.exitFor(TARGET) !== exitIp) return null
    return { exitIp, latencyMs, result: http ? (dns ? 'ok' : 'dns') : (dns ? 'http' : 'failed') }
  }
}
