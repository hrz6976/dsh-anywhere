import { EASYTIER_DB_NAME, type EasyTierNodeConfig } from '../worker/easytier/protocol.ts'
import { TAILSCALE_DB_NAME, type TailscaleNodeConfig } from '../worker/tailscale/protocol.ts'

export type Mesh = 'tailscale' | 'easytier'

const key = (mesh: Mesh) => `dsh-browser:${mesh}-enabled`

/** Opening settings or allocating an EasyTier instance ID is not a saved connection. */
export function savedNode(mesh: 'tailscale'): Promise<TailscaleNodeConfig | null>
export function savedNode(mesh: 'easytier'): Promise<EasyTierNodeConfig | null>
export function savedNode(mesh: Mesh): Promise<TailscaleNodeConfig | EasyTierNodeConfig | null>
export async function savedNode(mesh: Mesh): Promise<TailscaleNodeConfig | EasyTierNodeConfig | null> {
  if (typeof indexedDB === 'undefined') return null
  const name = mesh === 'tailscale' ? TAILSCALE_DB_NAME : EASYTIER_DB_NAME
  return new Promise(resolve => {
    let request: IDBOpenDBRequest
    try { request = indexedDB.open(name) } catch { resolve(null); return }
    // Don't create an empty DB that would prevent the Worker's schema upgrade.
    request.onupgradeneeded = () => request.transaction?.abort()
    request.onerror = () => resolve(null)
    request.onblocked = () => resolve(null)
    request.onsuccess = () => {
      const db = request.result
      try {
        const stores = ['config', ...(mesh === 'tailscale' ? ['ipn_state'] : [])]
        const tx = db.transaction(stores)
        const config = tx.objectStore('config').get('node')
        const identities = mesh === 'tailscale' ? tx.objectStore('ipn_state').count() : null
        tx.oncomplete = () => resolve(config.result?.value ?? (identities?.result ? {} : null))
        tx.onabort = () => resolve(null)
      } catch {
        resolve(null)
      } finally {
        db.close()
      }
    }
  })
}

export async function shouldStartMesh(mesh: Mesh): Promise<boolean> {
  try {
    const value = localStorage.getItem(key(mesh))
    return value === null ? (await savedNode(mesh)) !== null : value === '1'
  } catch {
    return false
  }
}

// A persistent opt-out survives even an explicit one-off connection.
export const meshStartup = {
  enabled(mesh: Mesh): boolean {
    try {
      const value = localStorage.getItem(key(mesh))
      return value === null || value === '1'
    } catch { return false }
  },
  set(mesh: Mesh, enabled: boolean) {
    if (enabled) localStorage.removeItem(key(mesh))
    else localStorage.setItem(key(mesh), 'disabled')
  },
}

export function setMeshStartup(mesh: Mesh, enabled: boolean | null): void {
  try {
    if (enabled === null) localStorage.removeItem(key(mesh))
    else if (localStorage.getItem(key(mesh)) !== 'disabled') localStorage.setItem(key(mesh), enabled ? '1' : '0')
  } catch { /* Storage may be unavailable in a restricted browser. */ }
}
