/**
 * Persistent state store for the Dedicated Tailscale Worker backed by IndexedDB
 * (`dsh-browser-tailscale-v1`), completely decoupled from `OpfsVfs`'s exclusive
 * `FileSystemSyncAccessHandle` lock so Remote Mode works without booting `dsh-host`.
 *
 * - `ipn_state`: pre-hydrated into a synchronous `Map` before Go WASM starts
 *   (Tailscale's `ipn.StateStore` callbacks are synchronous) with serialized
 *   async write-through to IndexedDB.
 * - `config`: Tailscale node config (controlURL, hostname, exitNodeId, etc.).
 * - `hosts`: Saved remote host configs + TOFU host-key pins.
 * - `secrets`: RAM-only by default; persisted to IndexedDB only when caller
 *   explicitly passes `persist: true`.
 */
import {
  TAILSCALE_DB_NAME,
  type RemoteHostConfig,
  type RemoteHostSecret,
  type TailscaleNodeConfig,
} from './protocol.ts'

const DB_VERSION = 1
const STORE_IPN_STATE = 'ipn_state'
const STORE_CONFIG = 'config'
const STORE_HOSTS = 'hosts'
const STORE_SECRETS = 'secrets'
const CONFIG_KEY = 'node'

interface KeyValueEntry<T = unknown> {
  readonly key: string
  readonly value: T
}

function openIdb(factory: IDBFactory, dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(dbName, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      for (const name of [STORE_IPN_STATE, STORE_CONFIG, STORE_HOSTS, STORE_SECRETS]) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: 'key' })
        }
      }
    }
    req.onsuccess = () => { resolve(req.result) }
    req.onerror = () => { reject(req.error ?? new Error(`Failed to open IndexedDB "${dbName}"`)) }
  })
}

function readAllEntries<T>(db: IDBDatabase, storeName: string): Promise<KeyValueEntry<T>[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const req = tx.objectStore(storeName).getAll()
    req.onsuccess = () => { resolve((req.result ?? []) as KeyValueEntry<T>[]) }
    req.onerror = () => { reject(req.error ?? new Error(`Failed reading store "${storeName}"`)) }
  })
}

function putEntry<T>(db: IDBDatabase, storeName: string, key: string, value: T): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    tx.objectStore(storeName).put({ key, value } satisfies KeyValueEntry<T>)
    tx.oncomplete = () => { resolve() }
    tx.onerror = () => { reject(tx.error ?? new Error(`Failed writing "${storeName}/${key}"`)) }
    tx.onabort = () => { reject(tx.error ?? new Error(`Aborted writing "${storeName}/${key}"`)) }
  })
}

function deleteEntry(db: IDBDatabase, storeName: string, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    tx.objectStore(storeName).delete(key)
    tx.oncomplete = () => { resolve() }
    tx.onerror = () => { reject(tx.error ?? new Error(`Failed deleting "${storeName}/${key}"`)) }
    tx.onabort = () => { reject(tx.error ?? new Error(`Aborted deleting "${storeName}/${key}"`)) }
  })
}

function clearStore(db: IDBDatabase, storeName: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    tx.objectStore(storeName).clear()
    tx.oncomplete = () => { resolve() }
    tx.onerror = () => { reject(tx.error ?? new Error(`Failed clearing "${storeName}"`)) }
    tx.onabort = () => { reject(tx.error ?? new Error(`Aborted clearing "${storeName}"`)) }
  })
}

export class TailscaleStateStore {
  private readonly db: IDBDatabase | null
  private readonly ipnState = new Map<string, string>()
  private config: TailscaleNodeConfig = {}
  private readonly hosts = new Map<string, RemoteHostConfig>()
  /** RAM-resident secrets (also holds any hydrated opt-in persisted secrets). */
  private readonly secrets = new Map<string, RemoteHostSecret>()
  private writeChain: Promise<void> = Promise.resolve()

  private constructor(db: IDBDatabase | null) {
    this.db = db
  }

  static async open(options?: {
    indexedDB?: IDBFactory | null
    dbName?: string
  }): Promise<TailscaleStateStore> {
    const factory = options?.indexedDB !== undefined
      ? options.indexedDB
      : (typeof globalThis.indexedDB !== 'undefined' ? globalThis.indexedDB : null)
    if (factory === null) {
      return new TailscaleStateStore(null)
    }
    const db = await openIdb(factory, options?.dbName ?? TAILSCALE_DB_NAME)
    const store = new TailscaleStateStore(db)
    await store.hydrate()
    return store
  }

  private async hydrate(): Promise<void> {
    if (this.db === null) return
    const [ipnEntries, configEntries, hostEntries, secretEntries] = await Promise.all([
      readAllEntries<string>(this.db, STORE_IPN_STATE),
      readAllEntries<TailscaleNodeConfig>(this.db, STORE_CONFIG),
      readAllEntries<RemoteHostConfig>(this.db, STORE_HOSTS),
      readAllEntries<RemoteHostSecret>(this.db, STORE_SECRETS),
    ])
    for (const entry of ipnEntries) this.ipnState.set(entry.key, entry.value)
    const cfg = configEntries.find(e => e.key === CONFIG_KEY)?.value
    if (cfg !== undefined) this.config = cfg
    for (const entry of hostEntries) this.hosts.set(entry.key, entry.value)
    for (const entry of secretEntries) this.secrets.set(entry.key, entry.value)
  }

  private enqueueWrite(fn: () => Promise<void>): Promise<void> {
    const next = this.writeChain.then(fn, fn)
    this.writeChain = next.catch(() => {})
    return next
  }

  /** Synchronous Tailscale `StateStore.getState` adapter backed by pre-hydrated Map. */
  getIpnState(key: string): string {
    return this.ipnState.get(key) ?? ''
  }

  /** Synchronous Tailscale `StateStore.setState` adapter with async IndexedDB write-through. */
  setIpnState(key: string, hexValue: string): void {
    this.ipnState.set(key, hexValue)
    if (this.db !== null) {
      const db = this.db
      void this.enqueueWrite(() => putEntry(db, STORE_IPN_STATE, key, hexValue))
    }
  }

  /** Adapter object passed directly into Go WASM's `__tsWasmCreateNode({ stateStorage })`. */
  asGoStateStorage(): { getState: (id: string) => string; setState: (id: string, value: string) => void } {
    return {
      getState: (id: string) => this.getIpnState(id),
      setState: (id: string, value: string) => { this.setIpnState(id, value) },
    }
  }

  hasIpnState(): boolean {
    return this.ipnState.size > 0
  }

  getConfig(): TailscaleNodeConfig {
    return { ...this.config }
  }

  async setConfig(patch: Partial<TailscaleNodeConfig>): Promise<TailscaleNodeConfig> {
    const next: TailscaleNodeConfig = { ...this.config, ...patch }
    this.config = next
    if (this.db !== null) {
      const db = this.db
      await this.enqueueWrite(() => putEntry(db, STORE_CONFIG, CONFIG_KEY, next))
    }
    return { ...next }
  }

  listHosts(): RemoteHostConfig[] {
    return [...this.hosts.values()].map(h => ({ ...h }))
  }

  getHost(id: string): RemoteHostConfig | null {
    const h = this.hosts.get(id)
    return h ? { ...h } : null
  }

  async saveHost(host: RemoteHostConfig): Promise<RemoteHostConfig> {
    const prev = this.hosts.get(host.id)
    // Changing host or port invalidates any previously pinned TOFU fingerprint.
    const endpointChanged = prev !== undefined && (prev.host !== host.host || prev.port !== host.port)
    const normalized: RemoteHostConfig = endpointChanged
      ? { ...host, hostKeyType: undefined, hostKeyFingerprint: undefined }
      : { ...host }
    this.hosts.set(normalized.id, normalized)
    if (this.db !== null) {
      const db = this.db
      await this.enqueueWrite(() => putEntry(db, STORE_HOSTS, normalized.id, normalized))
    }
    return { ...normalized }
  }

  async setHostPin(hostId: string, keyType: string, fingerprint: string): Promise<RemoteHostConfig | null> {
    const existing = this.hosts.get(hostId)
    if (existing === undefined) return null
    const updated: RemoteHostConfig = { ...existing, hostKeyType: keyType, hostKeyFingerprint: fingerprint }
    this.hosts.set(hostId, updated)
    if (this.db !== null) {
      const db = this.db
      await this.enqueueWrite(() => putEntry(db, STORE_HOSTS, hostId, updated))
    }
    return { ...updated }
  }

  async deleteHost(hostId: string): Promise<void> {
    this.hosts.delete(hostId)
    this.secrets.delete(hostId)
    if (this.db !== null) {
      const db = this.db
      await this.enqueueWrite(async () => {
        await deleteEntry(db, STORE_HOSTS, hostId)
        await deleteEntry(db, STORE_SECRETS, hostId)
      })
    }
  }

  getHostSecret(hostId: string): RemoteHostSecret | null {
    const s = this.secrets.get(hostId)
    return s ? { ...s } : null
  }

  /**
   * Store credentials in Worker RAM by default; persist to IndexedDB only when
   * `persist: true` is explicitly passed.
   */
  async setHostSecret(hostId: string, secret: RemoteHostSecret | null, persist = false): Promise<void> {
    if (secret === null) {
      this.secrets.delete(hostId)
      if (this.db !== null) {
        const db = this.db
        await this.enqueueWrite(() => deleteEntry(db, STORE_SECRETS, hostId))
      }
      return
    }
    const copy: RemoteHostSecret = { ...secret }
    this.secrets.set(hostId, copy)
    if (this.db !== null) {
      const db = this.db
      if (persist) {
        await this.enqueueWrite(() => putEntry(db, STORE_SECRETS, hostId, copy))
      } else {
        await this.enqueueWrite(() => deleteEntry(db, STORE_SECRETS, hostId))
      }
    }
  }

  async flush(): Promise<void> {
    await this.writeChain
  }

  async clearAll(): Promise<void> {
    this.ipnState.clear()
    this.config = {}
    this.hosts.clear()
    this.secrets.clear()
    if (this.db !== null) {
      const db = this.db
      await this.enqueueWrite(async () => {
        await Promise.all([
          clearStore(db, STORE_IPN_STATE),
          clearStore(db, STORE_CONFIG),
          clearStore(db, STORE_HOSTS),
          clearStore(db, STORE_SECRETS),
        ])
      })
    }
  }

  close(): void {
    this.db?.close()
  }
}
