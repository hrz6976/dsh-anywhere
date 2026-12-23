import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { decodeDnsAResponse, encodeDnsAQuery } from '../../src/worker/easytier/dns.ts'
import {
  DEFAULT_EASYTIER_RELAY,
  encodeEasyTierToml,
  ipv4InCidr,
  isValidIpv4Address,
  isValidIpv4Cidr,
  normalizeEasyTierExitNodes,
  normalizeEasyTierPeers,
  type EasyTierRpcRequest,
  type EasyTierStatus,
  type EasyTierWorkerOutbound,
} from '../../src/worker/easytier/protocol.ts'
import { EasyTierMonitor } from '../../src/worker/easytier/metrics.ts'
import { EasyTierWorkerClient } from '../../src/worker/easytier/client.ts'
import { hasJspiApi } from '../../src/shared/jspi.ts'
import { EasyTierWasmRuntime } from '../../src/worker/easytier/runtime.ts'
import { createEasyTierNetBackend } from '../../src/worker/vm/easytier-net.ts'
import { EasyTierTunnel } from '../../src/worker/vm/easytier-tunnel.ts'
import type { RuntimeWebSocket } from '#easytier-runtime/websocket-host.ts'

describe('EasyTier protocol & config helpers', () => {
  it('validates IPv4 addresses, CIDRs, and subnet membership', () => {
    expect(isValidIpv4Address('10.144.144.10')).toBe(true)
    expect(isValidIpv4Address('256.0.0.1')).toBe(false)
    expect(isValidIpv4Address('10.1.2')).toBe(false)

    expect(isValidIpv4Cidr('10.144.144.10/24')).toBe(true)
    expect(isValidIpv4Cidr('10.144.144.10/33')).toBe(false)
    expect(isValidIpv4Cidr('10.144.144.10')).toBe(false)

    expect(ipv4InCidr('10.144.144.20', '10.144.144.10/24')).toBe(true)
    expect(ipv4InCidr('10.144.145.20', '10.144.144.10/24')).toBe(false)
    expect(ipv4InCidr('198.18.0.5', '10.144.144.10/24')).toBe(false)
    expect(ipv4InCidr('not-an-ip', '10.144.144.10/24')).toBe(false)
  })

  it('normalizes ws/wss peer URLs and exit nodes', () => {
    expect(normalizeEasyTierPeers('wss://relay.example.com/, ws://127.0.0.1:11011/ wss://relay.example.com/')).toEqual([
      'wss://relay.example.com/',
      'ws://127.0.0.1:11011/',
    ])
    expect(() => normalizeEasyTierPeers('tcp://1.2.3.4:11010')).toThrow(/wss:\/\/ or ws:\/\//)
    expect(() => normalizeEasyTierPeers('not a url')).toThrow(/Invalid EasyTier peer URL/)

    expect(normalizeEasyTierExitNodes('10.144.144.1, 10.144.144.2 10.144.144.1')).toEqual([
      '10.144.144.1',
      '10.144.144.2',
    ])
    expect(() => normalizeEasyTierExitNodes('bad-ip')).toThrow(/Invalid EasyTier exit node/)
  })

  it('encodes EasyTier TOML for static IPv4, DHCP, and exit nodes', () => {
    const staticToml = encodeEasyTierToml({
      instanceId: '00000000-0000-4000-8000-000000000001',
      hostname: 'browser-test',
      networkName: 'office',
      networkSecret: 's3cr3t',
      peers: ['wss://relay.example.com/'],
      ipv4: '10.144.144.10/24',
      exitNodes: ['10.144.144.1'],
      encryption: true,
    })
    expect(staticToml).toContain('ipv4 = "10.144.144.10/24"')
    expect(staticToml).not.toContain('dhcp = true')
    expect(staticToml).toContain('exit_nodes = ["10.144.144.1"]')
    expect(staticToml).toContain('uri = "wss://relay.example.com/"')
    expect(staticToml).toContain('no_tun = true')
    expect(staticToml).toContain('use_smoltcp = true')
    expect(staticToml).toContain('enable_encryption = true')

    const dhcpToml = encodeEasyTierToml({
      instanceId: '00000000-0000-4000-8000-000000000002',
      networkName: 'office',
      networkSecret: '',
      peers: ['ws://127.0.0.1:11011/'],
      encryption: false,
    })
    expect(dhcpToml).toContain('dhcp = true')
    expect(dhcpToml).toContain('enable_encryption = false')

    expect(() => encodeEasyTierToml({
      instanceId: '00000000-0000-4000-8000-000000000003',
      networkName: '',
      peers: ['wss://relay.example.com/'],
    })).toThrow(/network name/i)
    expect(() => encodeEasyTierToml({
      instanceId: '00000000-0000-4000-8000-000000000003',
      networkName: 'office',
      peers: [],
    })).toThrow(/network secret/i)
    const shared = encodeEasyTierToml({
      instanceId: crypto.randomUUID(), networkName: 'office', networkSecret: 'office-secret',
    })
    expect(shared).toContain(`uri = "${DEFAULT_EASYTIER_RELAY}"`)
    expect(shared).toContain('dhcp = true')
    expect(shared).toContain('enable_encryption = true')
    expect(staticToml).not.toContain(DEFAULT_EASYTIER_RELAY)
  })
})

describe('EasyTier DNS A-record codec', () => {
  it('encodes queries and decodes A responses with pointer compression', () => {
    const query = encodeDnsAQuery('example.com', 0x1234)
    expect(query.byteLength).toBeGreaterThan(12)

    // Build a minimal DNS response echoing the question + one compressed A answer (93.184.216.34).
    const answer = new Uint8Array([
      0xc0, 0x0c, // pointer to QNAME at offset 12
      0x00, 0x01, // TYPE A
      0x00, 0x01, // CLASS IN
      0x00, 0x00, 0x00, 0x3c, // TTL 60
      0x00, 0x04, // RDLENGTH 4
      93, 184, 216, 34,
    ])
    const response = new Uint8Array(query.byteLength + answer.byteLength)
    response.set(query, 0)
    response[2] = 0x81 // QR=1, RD=1
    response[3] = 0x80 // RA=1, RCODE=0
    response[7] = 1 // ANCOUNT=1
    response.set(answer, query.byteLength)

    expect(decodeDnsAResponse(response, 0x1234)).toEqual(['93.184.216.34'])
    expect(() => decodeDnsAResponse(response, 0x9999)).toThrow(/transaction ID mismatch/)

    // NXDOMAIN returns an empty address list.
    const nxdomain = response.slice()
    nxdomain[3] = 0x83
    nxdomain[7] = 0
    expect(decodeDnsAResponse(nxdomain, 0x1234)).toEqual([])
  })
})

describe('EasyTierWorkerClient & createEasyTierNetBackend', () => {
  it('routes RPC, TCP, UDP, and lookup over MessagePort and enforces pause/resume', async () => {
    const { port1, port2 } = new MessageChannel()
    const status: EasyTierStatus = {
      phase: 'running',
      running: true,
      connections: 1,
      peerCount: 1,
      ipv4: '10.144.144.10/24',
      config: { networkName: 'office', peers: ['wss://relay.example.com/'] },
      error: null,
    }
    const receivedWrites: string[] = []
    const receivedUdp: string[] = []

    port2.addEventListener('message', (event: MessageEvent<EasyTierRpcRequest>) => {
      const req = event.data
      const reply = (result: unknown): void => {
        port2.postMessage({ kind: 'res', id: req.id, ok: true, result } satisfies EasyTierWorkerOutbound)
      }
      if (req.op === 'getStatus') {
        reply(status)
      } else if (req.op === 'netLookup') {
        reply(['10.144.144.20'])
      } else if (req.op === 'netTcpOpen') {
        const { streamId } = req.payload as { streamId: number }
        reply({ ok: true })
        port2.postMessage({ kind: 'evt', event: 'tcpConnect', streamId } satisfies EasyTierWorkerOutbound)
        port2.postMessage({
          kind: 'evt',
          event: 'tcpData',
          streamId,
          data: new TextEncoder().encode('hello'),
        } satisfies EasyTierWorkerOutbound)
      } else if (req.op === 'netTcpWrite') {
        const { streamId, data } = req.payload as { streamId: number; data: Uint8Array }
        receivedWrites.push(new TextDecoder().decode(data))
        reply({ buffered: 0 })
        port2.postMessage({ kind: 'evt', event: 'tcpDrain', streamId, buffered: 0 } satisfies EasyTierWorkerOutbound)
      } else if (req.op === 'netTcpDestroy') {
        reply({ ok: true })
      } else if (req.op === 'netUdpOpen') {
        const { flowId } = req.payload as { flowId: number }
        reply({ ok: true })
        port2.postMessage({
          kind: 'evt',
          event: 'udpMessage',
          flowId,
          data: new TextEncoder().encode('pong'),
        } satisfies EasyTierWorkerOutbound)
      } else if (req.op === 'netUdpSend') {
        const { data } = req.payload as { data: Uint8Array }
        receivedUdp.push(new TextDecoder().decode(data))
        reply({ ok: true })
      } else if (req.op === 'netUdpClose') {
        reply({ ok: true })
      }
    })
    port2.start()

    const client = new EasyTierWorkerClient(port1)
    const net = createEasyTierNetBackend(client)
    try {
      expect(await client.getStatus()).toEqual(status)
      expect(await net.lookup('peer')).toEqual(['10.144.144.20'])

      const chunks: string[] = []
      const tcpReady = Promise.withResolvers<void>()
      const conn = net.connect({ host: '10.144.144.20', port: 8080 }, {
        onConnect: () => {},
        onData: (d) => {
          chunks.push(new TextDecoder().decode(d))
          tcpReady.resolve()
        },
        onEnd: () => {},
        onDrain: () => {},
        onClose: () => {},
      })
      conn.pause()
      conn.write(new TextEncoder().encode('ping'))
      await new Promise(r => setTimeout(r, 20))
      expect(chunks).toEqual([])
      conn.resume()
      await tcpReady.promise
      expect(chunks).toEqual(['hello'])
      expect(receivedWrites).toEqual(['ping'])
      conn.destroy()

      const udpGot = Promise.withResolvers<string>()
      const sock = net.udp!({ host: '10.144.144.20', port: 53 }, {
        onMessage: (d) => { udpGot.resolve(new TextDecoder().decode(d)) },
        onClose: () => {},
      })
      sock.send(new TextEncoder().encode('q'))
      expect(await udpGot.promise).toBe('pong')
      await vi.waitFor(() => expect(receivedUdp).toEqual(['q']))
      sock.close()
    } finally {
      client.close()
      port2.close()
    }
  })

  it('fails gracefully when client is null', async () => {
    const net = createEasyTierNetBackend(null)
    await expect(net.lookup('example.com')).rejects.toMatchObject({ code: 'ENOTFOUND' })
    const err = await new Promise<Error | null>((resolveClose) => {
      net.connect({ host: '10.144.144.20', port: 80 }, {
        onConnect() {},
        onData() {},
        onEnd() {},
        onDrain() {},
        onClose: resolveClose,
      })
    })
    expect(err?.message).toMatch(/EasyTier is not connected/i)
  })
})

describe('EasyTier exit monitoring', () => {
  const exit = '10.42.0.1'
  const local = '10.42.0.2/24'

  it('skips probes without a route, ignores mesh sockets and discards a result after a route change', async () => {
    const lookup = vi.fn(async () => ['192.0.2.1'])
    const rt = {
      exitFor: vi.fn(async (ip: string) => ip === exit ? null : exit),
      sendPackets: vi.fn(async () => { throw new Error('ICMP disabled') }),
      connectTcp: vi.fn(async () => { throw new Error('offline') }),
    } as unknown as EasyTierWasmRuntime
    const off = new EasyTierMonitor(rt, false)
    expect(await off.checkExit(local, lookup)).toBeNull()
    expect(rt.exitFor).not.toHaveBeenCalled()
    const monitor = new EasyTierMonitor(rt, true)
    expect(await monitor.trafficFor(exit)).toBeUndefined()
    expect(await monitor.trafficFor('1.1.1.1')).toBe(monitor.traffic)
    vi.mocked(rt.exitFor).mockResolvedValueOnce(null)
    expect(await monitor.checkExit(local, lookup)).toBeNull()
    expect(lookup).not.toHaveBeenCalled()
    expect(rt.sendPackets).not.toHaveBeenCalled()
    vi.mocked(rt.exitFor).mockResolvedValueOnce(exit).mockResolvedValueOnce(null)
    expect(await monitor.checkExit(local, lookup)).toBeNull()
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it('only consumes its own echo and distinguishes DNS failure from HTTP failure', async () => {
    const close = vi.fn(async () => {})
    const consumed: boolean[] = []
    const rt = {
      exitFor: async () => exit,
      sendPackets: async ([packet]: Uint8Array[]) => {
        const reply = packet.slice()
        reply.set(packet.subarray(16, 20), 12)
        reply.set(packet.subarray(12, 16), 16)
        reply[20] = 0
        const other = reply.slice()
        other[30] ^= 1
        consumed.push(monitor.receive(other), monitor.receive(reply), monitor.receive(reply))
      },
      connectTcp: vi.fn(async () => ({
        close, write: async (chunk: Uint8Array) => chunk.length,
        read: async () => ({ data: new TextEncoder().encode('HTTP/1.1 301 Moved') }),
      })),
    } as unknown as EasyTierWasmRuntime
    const monitor = new EasyTierMonitor(rt, true)
    const lookup = vi.fn(async () => [] as string[])
    const one = monitor.checkExit(local, lookup)
    expect(monitor.checkExit(local, lookup)).toBe(one)
    expect(await one).toMatchObject({ exitIp: exit, result: 'dns', latencyMs: expect.any(Number) })
    expect(consumed).toEqual([false, true, false])
    expect(close).toHaveBeenCalledTimes(1)
    vi.mocked(rt.connectTcp).mockRejectedValueOnce(new Error('refused'))
    lookup.mockResolvedValueOnce(['192.0.2.1'])
    expect(await monitor.checkExit(local, lookup)).toMatchObject({ result: 'http' })
  })

  it('keeps an exit available when ICMP times out and closes a stalled HTTP check', async () => {
    vi.useFakeTimers()
    try {
      const close = vi.fn(async () => {})
      const read = vi.fn().mockResolvedValueOnce({ data: new TextEncoder().encode('HTTP/1.1 200 OK') })
        .mockImplementation(() => new Promise(() => {}))
      const rt = {
        exitFor: async () => exit, sendPackets: async () => {},
        connectTcp: async () => ({ close, read, write: async (chunk: Uint8Array) => chunk.length }),
      } as unknown as EasyTierWasmRuntime
      const monitor = new EasyTierMonitor(rt, true)
      const lookup = async () => ['192.0.2.1']
      const ok = monitor.checkExit(local, lookup)
      await vi.advanceTimersByTimeAsync(2000)
      expect(await ok).toEqual({ exitIp: exit, latencyMs: null, result: 'ok' })
      const timeout = monitor.checkExit(local, lookup)
      await vi.advanceTimersByTimeAsync(4000)
      expect(await timeout).toMatchObject({ result: 'http' })
      expect(close).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('EasyTier prebuilt WASI WASM core', () => {
  it.runIf(hasJspiApi())('publishes the DHCP lease before opening any sockets', async () => {
    const module = await WebAssembly.compile(gunzipSync(readFileSync('prebuilds/easytier.wasm.gz')))
    const toml = encodeEasyTierToml({
      instanceId: crypto.randomUUID(), networkName: 'test', peers: ['ws://relay.invalid/'],
    })
    let cidr = ''
    const rt = new EasyTierWasmRuntime(module, toml, () => ({
      binaryType: 'arraybuffer', bufferedAmount: 0, send() {}, close() {}, addEventListener() {},
    }), event => {
      if (event.kind === 'dhcp_ipv4') cidr = event.message
    })
    try {
      await rt.ready
      await vi.waitFor(() => expect(isValidIpv4Cidr(cidr)).toBe(true), { timeout: 15_000 })
      const socket = await rt.bindUdp(0, 2_000)
      expect(socket.localAddress.ipv4).toBe(cidr.split('/')[0])
      await socket.close()
    } finally {
      await rt.stop()
    }
  })

  it.runIf(hasJspiApi())('boots prebuilds/easytier.wasm.gz, dials configured ws peer, and stops cleanly', async () => {
    const gz = readFileSync(resolve(process.cwd(), 'prebuilds/easytier.wasm.gz'))
    const raw = gunzipSync(gz)
    const module = await WebAssembly.compile(raw)

    const dialedUrls: string[] = []
    const stubSocket = (url: string): RuntimeWebSocket => {
      dialedUrls.push(url)
      return {
        binaryType: 'arraybuffer',
        bufferedAmount: 0,
        send() {},
        close() {},
        addEventListener() {},
      }
    }

    const toml = encodeEasyTierToml({
      instanceId: '00000000-0000-4000-8000-000000000099',
      hostname: 'unit-test',
      networkName: 'test-net',
      networkSecret: 'test-secret',
      peers: ['wss://relay.invalid/'],
      ipv4: '10.144.144.10/24',
      encryption: true,
    })

    const rt = new EasyTierWasmRuntime(module, toml, stubSocket)
    try {
      await rt.ready
      const health = await rt.health()
      expect(health.state).toBe(2) // INSTANCE_RUNNING
      expect(await rt.linkLatencyMs()).toBeNull()
      expect(await rt.exitFor('1.1.1.1')).toBeNull()

      // Wait briefly for the connector task's first scheduled dial turn.
      const deadline = Date.now() + 2_000
      while (dialedUrls.length === 0 && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 20))
      }
      expect(dialedUrls).toContain('wss://relay.invalid/')

      // Verify the smoltcp UDP data plane binds cleanly on the node's virtual IPv4.
      const udp = await rt.bindUdp(0, 2_000)
      expect(udp.localAddress.ipv4).toBe('10.144.144.10')
      expect(udp.localAddress.port).toBeGreaterThan(0)
      await udp.close()
    } finally {
      await rt.stop()
    }
  })
})

describe('EasyTier VM IP tunnel', () => {
  it('updates routes on DHCP events, transfers packets in both directions and fails closed on disconnect', async () => {
    const tunnel = new EasyTierTunnel()
    const { port1, port2 } = new MessageChannel()
    const client = new EasyTierWorkerClient(port1)
    const requests: EasyTierRpcRequest[] = []
    port2.onmessage = ({ data }: MessageEvent<EasyTierRpcRequest>) => {
      requests.push(data)
      port2.postMessage({ kind: 'res', id: data.id, ok: true, result: undefined })
    }
    const update = (ipv4: string | null, peerCount: number) => {
      const status: EasyTierStatus = {
        running: true, phase: 'running', config: {}, error: null, ipv4, peerCount, connections: peerCount,
      }
      port2.postMessage({ kind: 'evt', event: 'status', status } satisfies EasyTierWorkerOutbound)
    }
    try {
      tunnel.attach(client)
      update('10.73.12.7/16', 1)
      await vi.waitFor(() => expect(tunnel.ipv4).toBe(0x0a490c07))
      expect(requests[0]?.op).toBe('attachTunnel')
      expect(tunnel.routesIPv4(0x0a490001)).toBe(true)
      expect(tunnel.routesIPv4(0x0a4a0001)).toBe(false)
      expect(tunnel.resolve('my-tailnet-host')).toBeUndefined()

      const packet = new Uint8Array(20)
      packet.set([0x45, 0, 0, 20])
      packet.set([10, 73, 0, 1], 16)
      expect(tunnel.sendPacket(packet.slice())).toBe(true)
      await vi.waitFor(() => expect(requests[1]).toMatchObject({ op: 'sendPackets', payload: [packet] }))
      const receive = vi.fn()
      tunnel.onPacket = receive
      port2.postMessage({ kind: 'evt', event: 'packets', packets: [packet] } satisfies EasyTierWorkerOutbound)
      await vi.waitFor(() => expect(receive).toHaveBeenCalledWith(packet))

      update('10.73.12.7/16', 0)
      await vi.waitFor(() => expect(tunnel.ipv4).toBe(0))
      expect(tunnel.routesIPv4(0x0a490001)).toBe(true)
      expect(tunnel.sendPacket(packet)).toBe(false)
      update('10.74.0.2/24', 1)
      await vi.waitFor(() => expect(tunnel.ipv4).toBe(0x0a4a0002))
      expect(tunnel.routesIPv4(0x0a490001)).toBe(false)
      expect(tunnel.routesIPv4(0x0a4a0001)).toBe(true)
      tunnel.attach(null)
      expect(tunnel.ipv4).toBe(0)
      expect(tunnel.routesIPv4(0x0a4a0001)).toBe(true)
    } finally {
      client.close()
      port2.close()
    }
  })
})
