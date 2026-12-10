/**
 * `unkernel` `NetBackend` implementation backed by a `TailscaleWorkerClient`
 * over a `MessagePort`. Shares the single browser Tailscale node (zero double
 * login) and supports TCP, UDP, MagicDNS, and Exit Node DNS/egress.
 */
import type {
  NetBackend,
  NetConnection,
  NetConnectionEvents,
} from 'unkernel/web'
import type { TailscaleWorkerClient } from '../tailscale/client.ts'

type NetDatagramEvents = Parameters<NonNullable<NetBackend['udp']>>[1]
type NetDatagramSocket = ReturnType<NonNullable<NetBackend['udp']>>

export function createTailscaleNetBackend(client: TailscaleWorkerClient | null): NetBackend {
  return {
    connect(addr: { host: string; port: number }, ev: NetConnectionEvents): NetConnection {
      if (client === null) {
        queueMicrotask(() => {
          ev.onClose(new Error('Tailscale is not connected. Connect it under Settings → DSH Anywhere → Private networks.'))
        })
        return {
          write() {},
          end() {},
          destroy() {},
          pause() {},
          resume() {},
          buffered: 0,
        }
      }

      let buffered = 0
      let paused = false
      let destroyed = false
      const pendingData: Uint8Array[] = []
      let pendingEnd = false
      let pendingClose: { has: boolean; err: Error | null } = { has: false, err: null }

      const flushInbound = (): void => {
        while (!paused && !destroyed && pendingData.length > 0) {
          ev.onData(pendingData.shift()!)
        }
        if (!paused && !destroyed && pendingEnd) {
          pendingEnd = false
          ev.onEnd()
        }
        if (!paused && !destroyed && pendingClose.has) {
          const err = pendingClose.err
          pendingClose = { has: false, err: null }
          ev.onClose(err)
        }
      }

      const handle = client.netDialTcp(addr.host, addr.port, {
        onConnect: () => {
          if (!destroyed) ev.onConnect()
        },
        onData: (data) => {
          if (destroyed) return
          if (paused || pendingData.length > 0) {
            pendingData.push(data)
            return
          }
          ev.onData(data)
        },
        onEnd: () => {
          if (destroyed) return
          if (paused || pendingData.length > 0) {
            pendingEnd = true
            return
          }
          ev.onEnd()
        },
        onDrain: (remaining) => {
          buffered = remaining
          if (!destroyed) ev.onDrain()
        },
        onClose: (err) => {
          if (destroyed) return
          if (paused || pendingData.length > 0) {
            pendingClose = { has: true, err }
            return
          }
          ev.onClose(err)
        },
      })

      return {
        write(data: Uint8Array) {
          if (destroyed || data.byteLength === 0) return
          buffered += data.byteLength
          handle.write(data)
        },
        end() {
          if (!destroyed) handle.end()
        },
        destroy() {
          if (destroyed) return
          destroyed = true
          pendingData.length = 0
          handle.destroy()
        },
        pause() {
          paused = true
        },
        resume() {
          if (!paused) return
          paused = false
          flushInbound()
        },
        get buffered() {
          return buffered
        },
      }
    },

    udp(addr: { host: string; port: number }, ev: NetDatagramEvents): NetDatagramSocket {
      if (client === null) {
        queueMicrotask(() => {
          ev.onClose(new Error('Tailscale is not connected'))
        })
        return { send() {}, close() {} }
      }
      let closed = false
      const handle = client.netDialUdp(addr.host, addr.port, {
        onMessage: (data) => { if (!closed) ev.onMessage(data) },
        onClose: (err) => { if (!closed) { closed = true; ev.onClose(err) } },
      })
      return {
        send(data: Uint8Array) { if (!closed) handle.send(data) },
        close() {
          if (closed) return
          closed = true
          handle.close()
        },
      }
    },

    async lookup(name: string): Promise<string[]> {
      if (client === null) {
        const err = new Error(`ENOTFOUND: Tailscale is not connected (${name})`) as Error & { code: string }
        err.code = 'ENOTFOUND'
        throw err
      }
      try {
        const addrs = await client.netLookup(name)
        if (!Array.isArray(addrs) || addrs.length === 0) {
          const err = new Error(`ENOTFOUND: ${name}`) as Error & { code: string }
          err.code = 'ENOTFOUND'
          throw err
        }
        return addrs
      } catch (cause: unknown) {
        const msg = cause instanceof Error ? cause.message : String(cause)
        const err = new Error(msg) as Error & { code?: string }
        if (/ENOTFOUND|no such host|not found/i.test(msg)) err.code = 'ENOTFOUND'
        throw err
      }
    },

    close(): void {
      client?.close()
    },
  }
}
