/**
 * Typed client for the Dedicated Remote SSH Worker (`src/worker/remote/worker.ts`).
 */
import type {
  RemoteRpcRequest,
  RemoteSshConnectOptions,
  RemoteSshConnectResult,
  RemoteSshExecResult,
  RemoteWorkerEvent,
  RemoteWorkerOutbound,
} from './protocol.ts'

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
}

interface MessageEndpoint {
  postMessage(message: unknown, transfer?: Transferable[]): void
  addEventListener(type: 'message', listener: (event: MessageEvent<RemoteWorkerOutbound>) => void): void
  terminate?(): void
  close?(): void
  start?(): void
}

export class RemoteSshWorkerClient {
  private readonly endpoint: MessageEndpoint
  private nextRpcId = 1
  private closed = false

  private readonly pending = new Map<number, PendingRpc>()
  private readonly listeners = new Set<(evt: RemoteWorkerEvent) => void>()

  constructor(endpoint: Worker | MessagePort) {
    this.endpoint = endpoint as unknown as MessageEndpoint
    this.endpoint.addEventListener('message', (event) => {
      this.handleMessage(event.data)
    })
    this.endpoint.start?.()
  }

  onEvent(listener: (evt: RemoteWorkerEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private call<T>(op: string, payload?: unknown, transfer?: Transferable[]): Promise<T> {
    if (this.closed) return Promise.reject(new Error('SSH worker disconnected'))
    const id = this.nextRpcId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      })
      const req: RemoteRpcRequest = { kind: 'req', id, op, payload }
      if (transfer && transfer.length > 0) this.endpoint.postMessage(req, transfer)
      else this.endpoint.postMessage(req)
    })
  }

  private handleMessage(msg: RemoteWorkerOutbound): void {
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

    for (const listener of this.listeners) listener(msg)
  }

  attachEasyTierPort(port: MessagePort): Promise<{ attached: boolean }> {
    return this.call('attachEasyTierPort', { port }, [port])
  }

  attachTailscalePort(port: MessagePort | null): Promise<{ attached: boolean }> {
    return this.call('attachTailscalePort', { port }, port !== null ? [port] : undefined)
  }

  sshConnect(opts: RemoteSshConnectOptions): Promise<RemoteSshConnectResult> {
    return this.call('sshConnect', opts)
  }

  sshRespondHostKey(requestId: string, accepted: boolean): Promise<{ ok: true }> {
    return this.call('sshRespondHostKey', { requestId, accepted })
  }

  sshExec(connId: number, command: string, timeoutMs?: number): Promise<RemoteSshExecResult> {
    return this.call('sshExec', { connId, command, timeoutMs })
  }

  terminal(connId: number, command: string, cols: number, rows: number, port: MessagePort): Promise<void> {
    return this.call('terminal', { connId, command, cols, rows, port }, [port])
  }

  sshPing(connId: number, timeoutMs?: number): Promise<boolean> {
    return this.call('sshPing', { connId, timeoutMs })
  }

  sshClose(connId: number): Promise<{ closed: true }> {
    return this.call('sshClose', { connId })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.endpoint.terminate?.()
    this.endpoint.close?.()
    for (const p of this.pending.values()) p.reject(new Error('RemoteSshWorkerClient closed'))
    this.pending.clear()
  }
}
