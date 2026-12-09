/**
 * Persistent state store for the Dedicated EasyTier Worker backed by IndexedDB
 * (`dsh-browser-easytier-v1`). Persists the stable `instanceId` UUID and node
 * configuration across reloads.
 */
import { EASYTIER_DB_NAME, type EasyTierNodeConfig } from './protocol.ts'

const DB_VERSION = 1
const STORE_CONFIG = 'config'
const CONFIG_KEY = 'node'
const INSTANCE_ID_KEY = 'instance_id'

interface KeyValueEntry<T = unknown> {
  readonly key: string
  readonly value: T
}

function openIdb(factory: IDBFactory, dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(dbName, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_CONFIG)) {
        db.createObjectStore(STORE_CONFIG, { keyPath: 'key' })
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

export class EasyTierStateStore {
  private readonly db: IDBDatabase | null
  private config: EasyTierNodeConfig = {}
  private instanceId: string = crypto.randomUUID()
  private writeChain: Promise<void> = Promise.resolve()

  private constructor(db: IDBDatabase | null) {
    this.db = db
  }

  static async open(options?: {
    indexedDB?: IDBFactory | null
    dbName?: string
  }): Promise<EasyTierStateStore> {
    const factory = options?.indexedDB !== undefined
      ? options.indexedDB
      : (typeof globalThis.indexedDB !== 'undefined' ? globalThis.indexedDB : null)
    if (factory === null) {
      return new EasyTierStateStore(null)
    }
    const db = await openIdb(factory, options?.dbName ?? EASYTIER_DB_NAME)
    const store = new EasyTierStateStore(db)
    await store.hydrate()
    return store
  }

  private async hydrate(): Promise<void> {
    if (this.db === null) return
    const entries = await readAllEntries<unknown>(this.db, STORE_CONFIG)
    const cfg = entries.find(e => e.key === CONFIG_KEY)?.value as EasyTierNodeConfig | undefined
    if (cfg !== undefined && typeof cfg === 'object' && cfg !== null) {
      this.config = cfg
    }
    const savedId = entries.find(e => e.key === INSTANCE_ID_KEY)?.value
    if (typeof savedId === 'string' && savedId.trim() !== '') {
      this.instanceId = savedId
    } else {
      const db = this.db
      const id = this.instanceId
      await this.enqueueWrite(() => putEntry(db, STORE_CONFIG, INSTANCE_ID_KEY, id))
    }
  }

  private enqueueWrite(fn: () => Promise<void>): Promise<void> {
    const next = this.writeChain.then(fn, fn)
    this.writeChain = next.catch(() => {})
    return next
  }

  getInstanceId(): string {
    return this.instanceId
  }

  getConfig(): EasyTierNodeConfig {
    return { ...this.config }
  }

  async setConfig(patch: Partial<EasyTierNodeConfig>): Promise<EasyTierNodeConfig> {
    const next: EasyTierNodeConfig = { ...this.config, ...patch }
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
    this.config = {}
    this.instanceId = crypto.randomUUID()
    if (this.db !== null) {
      const db = this.db
      await this.enqueueWrite(() => clearStore(db, STORE_CONFIG))
    }
  }

  close(): void {
    this.db?.close()
  }
}
