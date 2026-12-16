import { meshWorker } from '../../../src/page/mesh-worker.ts'
import { meshStopped, savedNode, setMeshStopped } from '../../../src/page/mesh-startup.ts'
import { attachToTailscaleWorker, createAttachedTailscalePort } from '../../../src/worker/tailscale/client.ts'
import type { TailscaleStartOptions, TailscaleStatus, TailscaleWorkerEvent } from '../../../src/worker/tailscale/protocol.ts'

export function createTailscaleNode(url: URL, attach: (port: MessagePort | null) => Promise<unknown>) {
  const listeners = new Set<(evt: TailscaleWorkerEvent) => void>()
  const node = meshWorker(url, 'dsh-tailscale', worker => {
    const client = attachToTailscaleWorker(worker)
    client.onEvent(evt => {
      if (node.signal.aborted) return
      for (const listener of listeners) listener(evt)
    })
    return client
  }, createAttachedTailscalePort, attach)

  const api = {
    async getStatus(): Promise<TailscaleStatus> {
      return await node.client?.getStatus() ?? {
        phase: 'idle', ipnState: 'NoState', netMap: null, authUrl: null, error: null,
        config: await savedNode('tailscale') ?? {},
      }
    },
    async start(config?: TailscaleStartOptions) {
      const client = await node.ready()
      setMeshStopped('tailscale', false)
      return client.start(config)
    },
    async login() {
      const client = await node.ready()
      setMeshStopped('tailscale', false)
      return client.login()
    },
    async logout() {
      node.signal.throwIfAborted()
      setMeshStopped('tailscale', true)
      const client = node.client
      if (!client) return { ok: true } as const
      const result = await client.logout()
      if (client === node.client) node.disconnect()
      return result
    },
    setPrefs: async (prefs: { exitNodeId?: string; routeAll?: boolean }) => (await node.ready()).setPrefs(prefs),
    onEvent(listener: (evt: TailscaleWorkerEvent) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return Object.assign(node, {
    api,
    async reset() {
      const client = node.client
      if (!client) return
      await client.resetState()
      if (client === node.client) node.disconnect()
    },
    async restore() {
      if (await savedNode('tailscale') && !meshStopped('tailscale') && !node.signal.aborted && !node.client) {
        await api.start()
      }
    },
  })
}
