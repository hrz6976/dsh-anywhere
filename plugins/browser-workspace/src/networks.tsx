import { useEffect, useState, useSyncExternalStore } from 'react'
import type { MeshPlugins } from '../../../src/page/mesh-plugins.ts'

type Networks = ReturnType<MeshPlugins['getSnapshot']>
type Client<K extends keyof Networks> = NonNullable<Networks[K]>['api']
export interface MeshRowProps<K extends keyof Networks> {
  client: Client<K>
  status: Awaited<ReturnType<Client<K>['getStatus']>> | null
  setStatus(next: Awaited<ReturnType<Client<K>['getStatus']>>): void
  last?: boolean
}

export const meshPlugins = () => (globalThis as { __DSH_BROWSER__?: { networks: MeshPlugins } }).__DSH_BROWSER__?.networks

export function useNetworks() {
  const plugins = meshPlugins()!
  return useSyncExternalStore(plugins.subscribe, plugins.getSnapshot)
}

export function useMeshStatus<T>(client?: {
  getStatus(): Promise<T>
  onEvent(listener: (event: { event: string; status?: T }) => void): () => void
}) {
  const [status, setStatus] = useState<T | null>(null)
  useEffect(() => {
    setStatus(null)
    if (!client) return
    let current = true
    void client.getStatus().then(next => { if (current) setStatus(next) }, () => {})
    const off = client.onEvent(evt => {
      if (evt.event === 'status' && evt.status) {
        current = false
        setStatus(evt.status)
      }
    })
    return () => { current = false; off() }
  }, [client])
  return [client ? status : null, setStatus] as const
}
