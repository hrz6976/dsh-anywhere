import { type ComponentType, useEffect, useState, useSyncExternalStore } from 'react'
import type { TailscalePeerInfo } from '../../../src/worker/tailscale/protocol.ts'
import type { RemoteHostConfig } from '../../../src/remote/types.ts'
import type { MeshPlugins } from '../../../src/page/mesh-plugins.ts'

type Networks = ReturnType<MeshPlugins['getSnapshot']>
type Client<K extends keyof Networks> = NonNullable<Networks[K]>['api']
export interface MeshRowProps<K extends keyof Networks> {
  client: Client<K>
  status: Awaited<ReturnType<Client<K>['getStatus']>> | null
  setStatus(next: Awaited<ReturnType<Client<K>['getStatus']>>): void
  last?: boolean
  isEgress?: boolean
}

export interface PeerProps {
  peers: readonly TailscalePeerInfo[]
  add(host: Pick<RemoteHostConfig, 'label' | 'host' | 'transport' | 'authMethod'>): void
}

type NetworkPanels = {
  [K in keyof Networks]: {
    api: Client<K>
    Row: ComponentType<MeshRowProps<K>>
    ExitRow: ComponentType<MeshRowProps<K>>
  } & (K extends 'tailscale' ? { Peers: ComponentType<PeerProps> } : {})
}

export const meshPlugins = () => (globalThis as { __DSH_BROWSER__?: { networks: MeshPlugins } }).__DSH_BROWSER__?.networks

export function useNetworks() {
  const plugins = meshPlugins()!
  return useSyncExternalStore(plugins.subscribe, plugins.getSnapshot) as NetworkPanels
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

export function NetworkStatus({ state, label }: { state: 'success' | 'warn' | 'error' | 'idle'; label: string }) {
  const dot = state === 'idle' ? 'var(--dsw-alias-label-tertiary)' : `var(--dsw-alias-state-${state}-primary)`
  return <span role="status" style={{
    display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, whiteSpace: 'nowrap',
    color: 'var(--dsw-alias-label-primary)',
  }}>
    <span style={{ width: 7, height: 7, borderRadius: '50%', background: dot }} />
    {label}
  </span>
}
