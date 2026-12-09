import { describe, expect, it, vi } from 'vitest'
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

function tailscaleLikeOverlay(state: { backend: NetBackend | null; exit: boolean }): Overlay {
  return {
    backend: () => state.backend,
    ownsName: name => !name.includes('.') || name.endsWith('.ts.net'),
    ownsAddress: ip => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip),
    isEgress: () => state.exit,
  }
}

describe('routedBackend', () => {
  it('sends public traffic to the egress and tailnet names/addresses to a connected overlay', async () => {
    const wisp = fakeBackend('wisp', ['198.18.0.5'])
    const ts = fakeBackend('ts', ['100.64.0.42'])
    const state = { backend: ts as NetBackend | null, exit: false }
    const net = routedBackend({ egress: wisp, overlays: [tailscaleLikeOverlay(state)] })

    expect(await net.lookup('github.com')).toEqual(['198.18.0.5'])
    expect(await net.lookup('devbox')).toEqual(['100.64.0.42'])
    expect(await net.lookup('devbox.tail1234.ts.net')).toEqual(['100.64.0.42'])

    net.connect({ host: '198.18.0.5', port: 443 }, noopEvents)
    net.connect({ host: '100.64.0.42', port: 22 }, noopEvents)
    net.udp!({ host: '100.64.0.42', port: 53 }, { onMessage() {}, onClose() {} })
    expect(wisp.connects).toEqual(['198.18.0.5:443'])
    expect(ts.connects).toEqual(['100.64.0.42:22', 'udp:100.64.0.42:53'])
  })

  it('falls back to the egress while the overlay is down, and refuses its addresses', async () => {
    const wisp = fakeBackend('wisp', ['198.18.0.9'])
    const state = { backend: null as NetBackend | null, exit: false }
    const net = routedBackend({ egress: wisp, overlays: [tailscaleLikeOverlay(state)] })

    expect(await net.lookup('devbox')).toEqual(['198.18.0.9'])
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

  it('routes everything through the overlay while it offers an exit, except Wisp-issued addresses', async () => {
    const wisp = fakeBackend('wisp', ['198.18.0.5'])
    const ts = fakeBackend('ts', ['93.184.216.34'])
    const state = { backend: ts as NetBackend | null, exit: true }
    const net = routedBackend({ egress: wisp, overlays: [tailscaleLikeOverlay(state)] })

    expect(await net.lookup('example.com')).toEqual(['93.184.216.34'])
    net.connect({ host: '93.184.216.34', port: 443 }, noopEvents)
    // A connection to an address Wisp handed out before the exit was selected stays on Wisp.
    net.connect({ host: '198.18.0.5', port: 443 }, noopEvents)
    expect(ts.connects).toEqual(['93.184.216.34:443'])
    expect(wisp.connects).toEqual(['198.18.0.5:443'])
  })

  it('unreachableBackend fails lookups with ENOTFOUND', async () => {
    await expect(unreachableBackend('no proxy').lookup('x.com')).rejects.toMatchObject({ code: 'ENOTFOUND' })
  })
})
