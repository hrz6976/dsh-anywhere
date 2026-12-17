/**
 * Typed client for communicating with the Dedicated EasyTier Worker over a
 * `MessagePort`. Usable from the browser Page, the local `dsh-host` Worker,
 * `unkernel-worker`, and `remote-worker`.
 */
import type {
  EasyTierAttachPortMessage,
  EasyTierExitCheck,
  EasyTierMetrics,
  EasyTierNodeConfig,
  EasyTierRpcRequest,
  EasyTierStartOptions,
  EasyTierStatus,
  EasyTierWorkerEvent,
  EasyTierWorkerOutbound,
} from './protocol.ts'

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
}

export interface EasyTierTcpCallbacks {
  onConnect(): void
  onData(data: Uint8Array): void
  onEnd(): void
  onDrain(buffered: number): void
  onClose(error: Error | null): void
}

export interface EasyTierTcpHandle {
  write(data: Uint8Array): void
  end(): void
  destroy(): void
}

export interface EasyTierUdpCallbacks {
  onMessage(data: Uint8Array): void
  onClose(error: Error | null): void
}

export interface EasyTierUdpHandle {
  send(data: Uint8Array): void
  close(): void
}

/** Attach a fresh `MessagePort` to an EasyTier Dedicated Worker and return the client. */
export function attachToEasyTierWorker(worker: Worker): EasyTierWorkerClient {
  const { port1, port2 } = new MessageChannel()
  const msg: EasyTierAttachPortMessage = { t: 'easytier-attach-port', port: port2 }
  worker.postMessage(msg, [port2])
  return new EasyTierWorkerClient(port1)
}

/** Create a transferable `MessagePort` already attached to an EasyTier Worker for another Worker. */
export function createAttachedEasyTierPort(worker: Worker): MessagePort {
  const { port1, port2 } = new MessageChannel()
  const msg: EasyTierAttachPortMessage = { t: 'easytier-attach-port', port: port2 }
  worker.postMessage(msg, [port2])
  return port1
}

export class EasyTierWorkerClient {
  private readonly port: MessagePort
  private closed = false
  private nextRpcId = 1
  private nextTcpId = 1
  private nextUdpId = 1

  private readonly pending = new Map<number, PendingRpc>()
  private readonly tcpStreams = new Map<number, EasyTierTcpCallbacks>()
  private readonly udpFlows = new Map<number, EasyTierUdpCallbacks>()
  private readonly listeners = new Set<(evt: EasyTierWorkerEvent) => void>()

  private lastStatus: EasyTierStatus | null = null

  constructor(port: MessagePort) {
    this.port = port
    this.port.addEventListener('message', (event: MessageEvent<EasyTierWorkerOutbound>) => {
      this.handleMessage(event.data)
    })
    this.port.start()
  }

  get status(): EasyTierStatus | null {
    return this.lastStatus
  }

  onEvent(listener: (evt: EasyTierWorkerEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private call<T>(op: string, payload?: unknown, transfer?: Transferable[]): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Mesh client closed'))
    const id = this.nextRpcId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      })
      const req: EasyTierRpcRequest = { kind: 'req', id, op, payload }
      if (transfer && transfer.length > 0) this.port.postMessage(req, transfer)
      else this.port.postMessage(req)
    })
  }

  private handleMessage(msg: EasyTierWorkerOutbound): void {
    if (!msg || typeof msg !== 'object') return
    if (msg.kind === 'res') {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      if (msg.ok) p.resolve(msg.result)
      else p.reject(new Error(msg.error))
      return
    }
    if (msg.kind !== 'evt') return

    switch (msg.event) {
      case 'status':
        this.lastStatus = msg.status
        break
      case 'tcpConnect':
        this.tcpStreams.get(msg.streamId)?.onConnect()
        return
      case 'tcpData':
        this.tcpStreams.get(msg.streamId)?.onData(msg.data)
        return
      case 'tcpEnd':
        this.tcpStreams.get(msg.streamId)?.onEnd()
        return
      case 'tcpDrain':
        this.tcpStreams.get(msg.streamId)?.onDrain(msg.buffered)
        return
      case 'tcpClose': {
        const cb = this.tcpStreams.get(msg.streamId)
        this.tcpStreams.delete(msg.streamId)
        cb?.onClose(msg.error !== null ? new Error(msg.error) : null)
        return
      }
      case 'udpMessage':
        this.udpFlows.get(msg.flowId)?.onMessage(msg.data)
        return
      case 'udpClose': {
        const cb = this.udpFlows.get(msg.flowId)
        this.udpFlows.delete(msg.flowId)
        cb?.onClose(msg.error !== null ? new Error(msg.error) : null)
        return
      }
    }

    for (const listener of this.listeners) listener(msg)
  }

  attachTunnel(): Promise<void> {
    return this.call('attachTunnel')
  }

  sendPackets(packets: Uint8Array[]): Promise<void> {
    return this.call('sendPackets', packets, packets.map(packet => packet.buffer as ArrayBuffer))
  }

  getStatus(): Promise<EasyTierStatus> {
    return this.call<EasyTierStatus>('getStatus').then((s) => {
      this.lastStatus = s
      return s
    })
  }

  getMetrics(): Promise<EasyTierMetrics | null> {
    return this.call('getMetrics')
  }

  checkExit(): Promise<EasyTierExitCheck | null> {
    return this.call('checkExit')
  }

  start(config?: EasyTierStartOptions): Promise<EasyTierStatus> {
    return this.call<EasyTierStatus>('start', config).then((s) => {
      this.lastStatus = s
      return s
    })
  }

  stop(): Promise<EasyTierStatus> {
    return this.call<EasyTierStatus>('stop').then((s) => {
      this.lastStatus = s
      return s
    })
  }

  setConfig(patch: Partial<EasyTierNodeConfig>): Promise<EasyTierStatus> {
    return this.call<EasyTierStatus>('setConfig', patch).then((s) => {
      this.lastStatus = s
      return s
    })
  }

  createPort(): Promise<MessagePort> {
    return this.call('createPort')
  }

  flush(): Promise<{ flushed: true }> {
    return this.call('flush')
  }

  resetState(): Promise<{ reset: true }> {
    return this.call('resetState')
  }

  netLookup(name: string): Promise<string[]> {
    return this.call('netLookup', { name })
  }

  netDialTcp(host: string, port: number, callbacks: EasyTierTcpCallbacks): EasyTierTcpHandle {
    const streamId = this.nextTcpId++
    this.tcpStreams.set(streamId, callbacks)
    void this.call('netTcpOpen', { streamId, host, port }).catch((err: unknown) => {
      const cb = this.tcpStreams.get(streamId)
      this.tcpStreams.delete(streamId)
      cb?.onClose(err instanceof Error ? err : new Error(String(err)))
    })
    return {
      write: (data: Uint8Array) => {
        const copy = new Uint8Array(data)
        void this.call('netTcpWrite', { streamId, data: copy }, [copy.buffer]).catch(() => {})
      },
      end: () => { void this.call('netTcpEnd', { streamId }).catch(() => {}) },
      destroy: () => {
        this.tcpStreams.delete(streamId)
        void this.call('netTcpDestroy', { streamId }).catch(() => {})
      },
    }
  }

  netDialUdp(host: string, port: number, callbacks: EasyTierUdpCallbacks): EasyTierUdpHandle {
    const flowId = this.nextUdpId++
    this.udpFlows.set(flowId, callbacks)
    const opened = this.call('netUdpOpen', { flowId, host, port }).catch((err: unknown) => {
      const cb = this.udpFlows.get(flowId)
      this.udpFlows.delete(flowId)
      cb?.onClose(err instanceof Error ? err : new Error(String(err)))
    })
    return {
      send: (data: Uint8Array) => {
        const copy = new Uint8Array(data)
        void opened.then(() => {
          if (this.udpFlows.has(flowId)) return this.call('netUdpSend', { flowId, data: copy }, [copy.buffer])
        }).catch(() => {})
      },
      close: () => {
        this.udpFlows.delete(flowId)
        void opened.then(() => this.call('netUdpClose', { flowId })).catch(() => {})
      },
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.port.postMessage({ kind: 'req', id: 0, op: 'detach' })
    this.port.close()
    const error = new Error('Mesh client closed')
    for (const cb of this.tcpStreams.values()) cb.onClose(error)
    for (const cb of this.udpFlows.values()) cb.onClose(error)
    this.tcpStreams.clear()
    this.udpFlows.clear()
    this.listeners.clear()
    for (const p of this.pending.values()) p.reject(new Error('EasyTierWorkerClient closed'))
    this.pending.clear()
  }
}
