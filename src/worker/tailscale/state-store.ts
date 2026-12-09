/**
 * Persistent state store for the Dedicated Tailscale Worker backed by IndexedDB
 * (`dsh-browser-tailscale-v1`).
 *
 * - `ipn_state`: pre-hydrated into a synchronous `Map` before Go WASM starts
 *   (Tailscale's `ipn.StateStore` callbacks are synchronous) with serialized
 *   async write-through to IndexedDB.
 * - `config`: Tailscale node config (controlURL, hostname, exitNodeId, etc.).
 */
import {
  TAILSCALE_DB_NAME,
  type TailscaleNodeConfig,
} from './protocol.ts'

const DB_VERSION = 1
const STORE_IPN_STATE = 'ipn_state'
const STORE_CONFIG = 'config'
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
      for (const name of [STORE_IPN_STATE, STORE_CONFIG]) {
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
    const [ipnEntries, configEntries] = await Promise.all([
      readAllEntries<string>(this.db, STORE_IPN_STATE),
      readAllEntries<TailscaleNodeConfig>(this.db, STORE_CONFIG),
    ])
    for (const entry of ipnEntries) this.ipnState.set(entry.key, entry.value)
    const cfg = configEntries.find(e => e.key === CONFIG_KEY)?.value
    if (cfg !== undefined) this.config = cfg
  }

  private enqueueWrite(fn: () => Promise<void>): Promise<void> {
    const next = this.writeChain.then(fn, fn)
    this.writeChain = next.catch(() => {})
    return next
  }

  getIpnState(key: string): string {
    return this.ipnState.get(key) ?? ''
  }

  setIpnState(key: string, hexValue: string): void {
    this.ipnState.set(key, hexValue)
    if (this.db !== null) {
      const db = this.db
      void this.enqueueWrite(() => putEntry(db, STORE_IPN_STATE, key, hexValue))
    }
  }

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

  async flush(): Promise<void> {
    await this.writeChain
  }

  async clearAll(): Promise<void> {
    this.ipnState.clear()
    this.config = {}
    if (this.db !== null) {
      const db = this.db
      await this.enqueueWrite(async () => {
        await Promise.all([
          clearStore(db, STORE_IPN_STATE),
          clearStore(db, STORE_CONFIG),
        ])
      })
    }
  }

  close(): void {
    this.db?.close()
  }
}
