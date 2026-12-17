import { meshWorker } from '../../../src/page/mesh-worker.ts'
import { meshStopped, rememberSubnet, savedNode, setMeshStopped } from '../../../src/page/mesh-startup.ts'
import { attachToEasyTierWorker, createAttachedEasyTierPort } from '../../../src/worker/easytier/client.ts'
import type { EasyTierNodeConfig, EasyTierStatus, EasyTierWorkerEvent } from '../../../src/worker/easytier/protocol.ts'

function browserSupportsJspi(): boolean {
  const wa = WebAssembly as unknown as { Suspending?: unknown; promising?: unknown }
  return typeof wa.Suspending === 'function' && typeof wa.promising === 'function'
}

function idleEasyTierStatus(): EasyTierStatus {
  return browserSupportsJspi()
    ? { phase: 'idle', running: false, connections: 0, peerCount: 0, ipv4: null, config: {}, error: null }
    : {
        phase: 'unsupported',
        running: false,
        connections: 0,
        peerCount: 0,
        ipv4: null,
        config: {},
        error: 'EasyTier requires WebAssembly JSPI support (Chrome/Edge 137+ or Firefox 153+).',
      }
}

export function createEasyTierNode(url: URL, attach: (port: MessagePort | null) => Promise<unknown>) {
  const listeners = new Set<(evt: EasyTierWorkerEvent) => void>()
  const node = meshWorker(url, 'dsh-easytier', worker => {
    const client = attachToEasyTierWorker(worker)
    client.onEvent(evt => {
      if (node.signal.aborted) return
      if (evt.event === 'status' && !evt.status.config.ipv4 && evt.status.ipv4) rememberSubnet(evt.status.ipv4)
      for (const listener of listeners) listener(evt)
    })
    return client
  }, createAttachedEasyTierPort, attach)

  const api = {
    getMetrics: async () => await node.client?.getMetrics() ?? null,
    checkExit: async () => await node.client?.checkExit() ?? null,
    getStatus: async (): Promise<EasyTierStatus> => await node.client?.getStatus() ?? { ...idleEasyTierStatus(), config: await savedNode('easytier') ?? {} },
    async start(config?: Partial<EasyTierNodeConfig>) {
      const next = await (await node.ready()).start(config)
      if (next.running) setMeshStopped('easytier', false)
      return next
    },
    async stop() {
      node.signal.throwIfAborted()
      setMeshStopped('easytier', true)
      return await node.client?.stop() ?? idleEasyTierStatus()
    },
    setConfig: async (patch: Partial<EasyTierNodeConfig>) => (await node.ready()).setConfig(patch),
    onEvent(listener: (evt: EasyTierWorkerEvent) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return Object.assign(node, {
    api,
    async restore() {
      if (browserSupportsJspi() && await savedNode('easytier') && !meshStopped('easytier') && !node.signal.aborted && !node.client) {
        await api.start()
      }
    },
  })
}
