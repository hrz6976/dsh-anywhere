import { EASYTIER_DB_NAME, type EasyTierNodeConfig } from '../worker/easytier/protocol.ts'
import { TAILSCALE_DB_NAME, type TailscaleNodeConfig } from '../worker/tailscale/protocol.ts'

type Mesh = 'tailscale' | 'easytier'

const key = (mesh: Mesh) => `dsh-browser:${mesh}-enabled`

/** Opening settings or allocating an EasyTier instance ID is not a saved connection. */
export function savedNode(mesh: 'tailscale'): Promise<TailscaleNodeConfig | null>
export function savedNode(mesh: 'easytier'): Promise<EasyTierNodeConfig | null>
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

// Only an explicit logout or disconnect pauses restoration until the next connection.
export function meshStopped(mesh: Mesh): boolean {
  try { return localStorage.getItem(key(mesh)) === '0' }
  catch { return false }
}

export function setMeshStopped(mesh: Mesh, stopped: boolean): void {
  try {
    if (stopped) localStorage.setItem(key(mesh), '0')
    else localStorage.removeItem(key(mesh))
  } catch { /* Storage may be unavailable in a restricted browser. */ }
}

// Reserve a DHCP subnet while disconnected without turning the lease into a static IP.
const subnetKey = 'dsh-browser:easytier-subnet'
export function lastSubnet() {
  try { return localStorage.getItem(subnetKey) }
  catch { return null }
}

export function rememberSubnet(cidr: string | null) {
  try {
    if (cidr) localStorage.setItem(subnetKey, cidr)
    else localStorage.removeItem(subnetKey)
  } catch { /* Storage may be unavailable in a restricted browser. */ }
}
