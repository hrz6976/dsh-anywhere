import { describe, expect, it, vi } from 'vitest'
import type { NetConnectionEvents } from 'unkernel/web'
import { EdgeNetwork } from '../../src/worker/modules/edge/network.ts'
import { configureGuestNetwork, guestNetwork } from '../../src/worker/vm/guest-network.ts'

describe('Edge.js WASIX sockets', () => {
  it('routes DNS and TCP through the guest backend and drains queued bytes before EOF', async () => {
    const lookup = vi.fn(async () => ['198.18.0.1'])
    const close = vi.fn()
    const wake = vi.fn(() => true)
    const connection = { buffered: 0, write: vi.fn(), destroy: vi.fn(), pause() {}, resume() {}, end() {} }
    let events!: NetConnectionEvents
    const net = new EdgeNetwork({
      lookup, close,
      connect(addr, ev) {
        expect(addr).toEqual({ host: '198.18.0.1', port: 443 })
        events = ev
        queueMicrotask(() => ev.onConnect())
        return connection
      },
    })
    net.setWakeCallback(wake)
    try {
      expect(await net.resolve('localhost')).toEqual(['127.0.0.1'])
      expect(await net.resolve('[::1]')).toEqual(['::1'])
      expect(await net.resolve('REGISTRY.test')).toEqual(['198.18.0.1'])
      expect(lookup).toHaveBeenCalledExactlyOnceWith('registry.test')
      const { id } = await net.connectTcp('', '198.18.0.1:443')
      expect(net.socketRead(id, 1)).toBeUndefined()
      expect(net.socketWrite(id, Uint8Array.of(4))).toBe(1)
      expect(connection.write).toHaveBeenCalledWith(Uint8Array.of(4))
      connection.buffered = 65536
      expect(net.socketWritable(id)).toBe(0)
      connection.buffered = 0
      events.onDrain()
      expect(wake).toHaveBeenLastCalledWith(id, 'writable')
      events.onData(Uint8Array.of(1))
      events.onData(Uint8Array.of(2, 3))
      expect(wake).toHaveBeenLastCalledWith(id, 'readable')
      events.onClose(null)
      expect(wake).toHaveBeenLastCalledWith(id, 'close')
      expect(net.socketRead(id, 2)).toEqual(Uint8Array.of(1, 2))
      expect(net.socketRead(id, 2)).toEqual(Uint8Array.of(3))
      expect(net.socketRead(id, 2)).toBeNull()
      expect(net.socketWritable(id)).toBe(0)
    } finally {
      net.close()
    }
    expect(connection.destroy).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('never falls back to public Wisp for private names or a disconnected exit', async () => {
    const net = new EdgeNetwork(guestNetwork())
    const setExit = (backend: string) => configureGuestNetwork({
      t: 'dsh-net-backend', backend, wispUrl: 'wss://relay.test/', cidr: null,
    })
    try {
      setExit('wisp')
      await expect(net.resolve('offline.ts.net')).rejects.toThrow('not connected')
      await expect(net.connectTcp('', '127.0.0.1:3000')).rejects.toThrow('Loopback')
      expect(await net.resolve('example.com')).toEqual(['198.18.0.1'])
      for (const exit of ['tailscale', 'easytier']) {
        setExit(exit)
        await expect(net.resolve('example.com')).rejects.toThrow('exit node unavailable')
        await expect(net.connectTcp('', '1.1.1.1:443')).rejects.toThrow('exit node unavailable')
      }
    } finally {
      net.close()
    }
  })
})
