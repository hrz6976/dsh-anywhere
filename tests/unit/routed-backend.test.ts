import { describe, expect, it, vi } from 'vitest'
import { isTailnetHost } from '../../src/worker/net/address.ts'
import { ipv4InCidr } from '../../src/worker/easytier/protocol.ts'
import type { TailscaleNetMap } from '../../src/worker/tailscale/protocol.ts'
import type { NetBackend } from 'unkernel/web'
import { routedBackend, unreachableBackend, type Overlay } from '../../src/worker/net/routed-backend.ts'

function fakeBackend(tag: string, lookupResult: string[] = [`${tag}-ip`]): NetBackend & { connects: string[] } {
  const connects: string[] = []
  return {
    connects,
    connect(addr, ev) {
      connects.push(`${addr.host}:${String(addr.port)}`)
      queueMicrotask(() => { ev.onConnect() })
      return { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 }
    },
    udp(addr, _ev) {
      connects.push(`udp:${addr.host}:${String(addr.port)}`)
      return { send() {}, close() {} }
    },
    lookup: vi.fn(async () => lookupResult),
  }
}

const noopEvents = { onConnect() {}, onData() {}, onEnd() {}, onDrain() {}, onClose() {} }

const netMap: TailscaleNetMap = {
  self: {
    id: 'self', name: 'browser.tail.ts.net.', hostName: 'browser', addresses: ['100.64.0.1'],
    machineKey: 'mk:self', nodeKey: 'nk:self', machineStatus: 'Authorized',
  },
  peers: [
    {
      id: 'peer', name: 'devbox.tail.ts.net.', hostName: 'devbox', os: 'linux', addresses: ['100.64.0.42'],
      machineKey: 'mk:peer', nodeKey: 'nk:peer', online: true, tailscaleSSHEnabled: true,
      exitNodeOption: false, exitNodeActive: false,
    },
  ],
  lockedOut: false,
}

function tailscaleLikeOverlay(state: { backend: NetBackend | null; netMap: TailscaleNetMap | null }): Overlay {
  return {
    backend: () => state.backend,
    ownsName: name => isTailnetHost(name, state.netMap),
    ownsAddress: ip => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip),
  }
}

describe('routedBackend', () => {
  it('sends public traffic to the egress and tailnet names/addresses to a connected overlay', async () => {
    const wisp = fakeBackend('wisp', ['198.18.0.5'])
    const ts = fakeBackend('ts', ['100.64.0.42'])
    const state = { backend: ts as NetBackend | null, netMap }
    const net = routedBackend({ egress: () => wisp, overlays: [tailscaleLikeOverlay(state)] })

    expect(await net.lookup('github.com')).toEqual(['198.18.0.1'])
    expect(await net.lookup('devbox')).toEqual(['100.64.0.42'])
    expect(await net.lookup('devbox.tail1234.ts.net')).toEqual(['100.64.0.42'])
    // Single-label names that are not netmap peers stay on the egress.
    expect(await net.lookup('localhost')).toEqual(['198.18.0.2'])

    net.connect({ host: '198.18.0.1', port: 443 }, noopEvents)
    net.connect({ host: '100.64.0.42', port: 22 }, noopEvents)
    net.udp!({ host: '100.64.0.42', port: 53 }, { onMessage() {}, onClose() {} })
    expect(wisp.connects).toEqual(['github.com:443'])
    expect(ts.connects).toEqual(['100.64.0.42:22', 'udp:100.64.0.42:53'])
  })

  it('refuses names and addresses while the owning overlay is offline', async () => {
    const wisp = fakeBackend('wisp', ['198.18.0.9'])
    const state = { backend: null as NetBackend | null, netMap }
    const net = routedBackend({ egress: () => wisp, overlays: [tailscaleLikeOverlay(state)] })

    await expect(net.lookup('devbox')).rejects.toMatchObject({ code: 'ENOTFOUND' })
    await expect(net.lookup('offline.ts.net')).rejects.toThrow()
    expect(wisp.lookup).not.toHaveBeenCalled()
    const closed = await new Promise<Error | null>((resolve) => {
      net.connect({ host: '100.64.0.42', port: 22 }, { ...noopEvents, onClose: resolve })
    })
    expect(closed?.message).toMatch(/not connected/)
    expect(wisp.connects).toEqual([])

    // The overlay attaches at runtime: no rebuild needed.
    const ts = fakeBackend('ts', ['100.64.0.42'])
    state.backend = ts
    expect(await net.lookup('devbox')).toEqual(['100.64.0.42'])
  })

  it('switches the public egress at runtime without rebuilding the router', async () => {
    const wisp = fakeBackend('wisp', ['198.18.0.5'])
    const exit = fakeBackend('exit', ['93.184.216.34'])
    const state = { backend: null as NetBackend | null, netMap }
    let egress: NetBackend = wisp
    const net = routedBackend({ egress: () => egress, overlays: [tailscaleLikeOverlay(state)] })

    expect(await net.lookup('example.com')).toEqual(['198.18.0.1'])
    net.connect({ host: '93.184.216.34', port: 443 }, noopEvents)
    expect(wisp.connects).toEqual(['93.184.216.34:443'])

    // Settings switches the backend to Tailscale: public traffic now follows the new egress.
    egress = exit
    expect(await net.lookup('example.com')).toEqual(['93.184.216.34'])
    net.connect({ host: '93.184.216.34', port: 443 }, noopEvents)
    expect(exit.connects).toEqual(['93.184.216.34:443'])

    // Retired synthetic addresses must never be delivered to the new exit.
    net.connect({ host: '198.18.0.1', port: 443 }, noopEvents)
    expect(wisp.connects).toEqual(['93.184.216.34:443'])
    expect(exit.connects).toEqual(['93.184.216.34:443'])
  })

  it('keeps synthetic names distinct across relay replacements', async () => {
    const a = fakeBackend('a', ['198.18.0.1'])
    const b = fakeBackend('b', ['198.18.0.1'])
    let relay = a
    const net = routedBackend({ egress: () => relay, overlays: [] })
    const [first] = await net.lookup('one.example')
    relay = b
    const [second] = await net.lookup('two.example')
    expect(first).not.toBe(second)
    net.connect({ host: first!, port: 80 }, noopEvents)
    net.connect({ host: second!, port: 80 }, noopEvents)
    expect(b.connects).toEqual(['two.example:80'])
  })

  it('unreachableBackend fails lookups with ENOTFOUND', async () => {
    await expect(unreachableBackend('no proxy').lookup('x.com')).rejects.toMatchObject({ code: 'ENOTFOUND' })
  })

  it('routes EasyTier overlay CIDR to EasyTier while keeping Wisp synthetic addresses on egress', async () => {
    const wisp = fakeBackend('wisp', ['198.18.0.7'])
    const et = fakeBackend('easytier', ['10.144.144.20'])
    const etState: { backend: NetBackend | null; ipv4: string | null } = {
      backend: et,
      ipv4: '10.144.144.10/24',
    }
    const easytierOverlay: Overlay = {
      backend: () => etState.backend,
      ownsName: () => false,
      ownsAddress: ip => etState.ipv4 !== null && ipv4InCidr(ip, etState.ipv4),
    }

    let egress: NetBackend = wisp
    const net = routedBackend({ egress: () => egress, overlays: [easytierOverlay] })

    // Overlay peer IP routes to EasyTier even while public egress is Wisp.
    net.connect({ host: '10.144.144.20', port: 8080 }, noopEvents)
    // Wisp synthetic 198.18.0.0/15 and non-overlay IPs stay on Wisp egress.
    const [relayIp] = await net.lookup('public.example')
    net.connect({ host: relayIp!, port: 443 }, noopEvents)
    net.connect({ host: '10.0.0.5', port: 80 }, noopEvents)
    expect(et.connects).toEqual(['10.144.144.20:8080'])
    expect(wisp.connects).toEqual(['public.example:443', '10.0.0.5:80'])

    // A disconnected network keeps ownership of its known addresses.
    etState.backend = null
    net.connect({ host: '10.144.144.20', port: 8081 }, noopEvents)
    expect(wisp.connects).toEqual(['public.example:443', '10.0.0.5:80'])

    // Switching egress to EasyTier routes all traffic to EasyTier (or unreachable when down).
    egress = et
    etState.backend = et
    net.connect({ host: '93.184.216.34', port: 443 }, noopEvents)
    expect(et.connects).toEqual(['10.144.144.20:8080', '93.184.216.34:443'])
  })
})
