import { WispNetworkBridge } from '../../../../node_modules/@wasmer/sdk/dist/wisp-network.js'
import { ChunkQueue } from '#unkernel/core/tailscale/bytes.ts'
import type { NetBackend, NetConnection } from 'unkernel/web'
import { isIpLiteral, isLoopbackHost } from '../../net/address.ts'

type Wake = Parameters<WispNetworkBridge['setWakeCallback']>[0]
interface Socket {
  connection: NetConnection
  queue: ChunkQueue
  ended: boolean
}

// Use the SDK's WASIX worker RPC and wake callbacks. Delegate DNS and TCP
// together to Linux's router so Wisp resolves names at the relay, and mesh
// names never go to the SDK's public DNS-over-HTTPS resolver.
export class EdgeNetwork extends WispNetworkBridge {
  private wake: Wake = () => true
  private next = 1
  private readonly sockets = new Map<number, Socket>()

  constructor(private readonly backend: NetBackend) { super() }

  override setWakeCallback(wake: Wake) { this.wake = wake }

  override async resolve(host: string) {
    if (isIpLiteral(host)) return [host.replace(/^\[|\]$/g, '')]
    if (isLoopbackHost(host)) return ['127.0.0.1']
    return this.backend.lookup(host.toLowerCase())
  }

  private notify(id: number, event: string) {
    if (this.sockets.has(id) && !this.wake(id, event)) setTimeout(() => this.notify(id, event), 0)
  }

  override async connectTcp(_local: string, peer: string) {
    const remote = new URL('tcp://' + peer)
    const host = remote.hostname.replace(/^\[|\]$/g, '')
    if (isLoopbackHost(host)) throw Error('Loopback is local to the sandbox')
    const id = this.next++
    const ready = Promise.withResolvers<void>()
    const queue = new ChunkQueue()
    const finish = (error?: Error | null) => {
      const socket = this.sockets.get(id)
      if (!socket || socket.ended) return
      socket.ended = true
      ready.reject(error ?? new Error('Socket closed before opening'))
      this.notify(id, error ? 'error' : 'close')
    }
    const connection = this.backend.connect({ host, port: Number(remote.port) }, {
      onConnect: () => ready.resolve(),
      onData: bytes => {
        queue.push(bytes)
        if (queue.length > 16 * 1024 * 1024) {
          connection.destroy()
          finish(new Error('Socket receive buffer full'))
          return
        }
        this.notify(id, 'readable')
      },
      onDrain: () => this.notify(id, 'writable'),
      onEnd: () => finish(),
      onClose: finish,
    })
    this.sockets.set(id, { connection, queue, ended: false })
    try {
      await ready.promise
      queueMicrotask(() => this.notify(id, 'writable'))
      return { id, local: '0.0.0.0:0', peer }
    } catch (error) {
      this.socketClose(id)
      throw error
    }
  }

  override socketRead(id: number, maximum: number) {
    const socket = this.sockets.get(id)
    if (!socket) return null
    if (!socket.queue.length) return socket.ended ? null : undefined
    return socket.queue.take(Math.min(maximum, socket.queue.length))
  }

  override socketWrite(id: number, bytes: Uint8Array) {
    const socket = this.sockets.get(id)
    if (!socket || socket.ended) throw Error('Socket closed')
    socket.connection.write(bytes)
    return bytes.length
  }

  override socketFlush(id: number) { return this.socketWritable(id) > 0 }
  override socketReadable(id: number) {
    const socket = this.sockets.get(id)
    return socket?.queue.length || (socket && !socket.ended ? -1 : 0)
  }
  override socketWritable(id: number) {
    const socket = this.sockets.get(id)
    return socket && !socket.ended ? Math.max(0, 65536 - socket.connection.buffered) : 0
  }

  override socketSetNoDelay() {}
  override socketSetKeepAlive() {}

  override socketRefresh(id: number) {
    queueMicrotask(() => {
      const socket = this.sockets.get(id)
      if (socket?.queue.length) this.notify(id, 'readable')
      if (socket?.ended) this.notify(id, 'close')
      else if (this.socketWritable(id)) this.notify(id, 'writable')
    })
  }

  override socketClose(id: number) {
    const socket = this.sockets.get(id)
    this.sockets.delete(id)
    socket?.connection.destroy()
  }

  override close() {
    for (const id of this.sockets.keys()) this.socketClose(id)
    this.backend.close?.()
    super.close()
  }
}
