import type { createTailscaleNode } from '../../plugins/tailscale/src/node.ts'
import type { createEasyTierNode } from '../../plugins/easytier/src/node.ts'
import type { createBrowserApi } from './control.ts'
import { TAILSCALE_DB_NAME } from '../worker/tailscale/protocol.ts'
import { EASYTIER_DB_NAME } from '../worker/easytier/protocol.ts'
import { rememberSubnet, setMeshStopped } from './mesh-startup.ts'

type Networks = {
  tailscale?: ReturnType<typeof createTailscaleNode> & { Row: unknown; ExitRow: unknown; Peers: unknown }
  easytier?: ReturnType<typeof createEasyTierNode> & { Row: unknown; ExitRow: unknown }
}

export function createMeshPlugins(base: URL, host: ReturnType<typeof createBrowserApi>) {
  let active: Networks = {}
  const listeners = new Set<() => void>()
  const notify = () => { for (const listener of listeners) listener() }
  return {
    workerUrl(name: keyof Networks) {
      return new URL(`./${name}-worker.js${base.search}`, base)
    },
    setEasyTierPort: host.setEasyTierPort,
    setTailscalePort: host.setTailscalePort,
    getSnapshot: () => active,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    register<K extends keyof Networks>(name: K, node: NonNullable<Networks[K]>) {
      if (active[name]) throw new Error(`${name} already registered`)
      active = { ...active, [name]: node }
      notify()
      void node.restore().catch(error => console.warn(`Cannot restore ${name}`, error))
      return () => {
        if (active[name] !== node) return
        active = { ...active }
        delete active[name]
        node.dispose()
        notify()
      }
    },
    flush: () => Promise.all(Object.values(active).map(node => node.client?.flush())),
    async reset() {
      setMeshStopped('tailscale', false)
      setMeshStopped('easytier', false)
      rememberSubnet(null)
      if (active.tailscale?.client) await active.tailscale.reset()
      else await deleteNode(TAILSCALE_DB_NAME)
      if (active.easytier?.client) await active.easytier.client.resetState()
      else await deleteNode(EASYTIER_DB_NAME)
    },
  }
}

export type MeshPlugins = ReturnType<typeof createMeshPlugins>

function deleteNode(name: string) {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('Close other tabs before resetting network data'))
  })
}
