/**
 * Transport-neutral page-side IndexedDB store for saved Remote Hosts, TOFU
 * host-key pins, and optional credentials (`dsh-browser-remote-v1`).
 *
 * Completely decoupled from `tailscale-worker` so managing or connecting to an
 * SSH-over-Wisp host never spawns Tailscale.
 *
 * - `hosts`: Saved `RemoteHostConfig` entries and TOFU host-key pins.
 * - `secrets`: Persisted to IndexedDB only when `persist: true` is passed;
 *   otherwise stored ephemerally in `sessionStorage` (survives same-tab reload
 *   when switching to Remote Mode, cleared when the tab closes).
 */
import {
  REMOTE_DB_NAME,
  type RemoteHostConfig,
  type RemoteHostSecret,
} from './types.ts'

const DB_VERSION = 1
const STORE_HOSTS = 'hosts'
const STORE_SECRETS = 'secrets'
const SESSION_SECRET_PREFIX = 'dsh-browser:remote-secret:'

// Tabs can save a host and its credentials at different times. A host ID alone
// cannot tell us which account a stored password or key belongs to.
interface StoredSecret {
  account: string
  secret: RemoteHostSecret
}

function account(host: RemoteHostConfig): string {
  return JSON.stringify([host.transport, host.host, host.port, host.username, host.authMethod])
}

interface KeyValueEntry<T = unknown> {
  readonly key: string
  readonly value: T
}

function openIdb(factory: IDBFactory, dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(dbName, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      for (const name of [STORE_HOSTS, STORE_SECRETS]) {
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

export class RemoteHostStore {
  private readonly db: IDBDatabase | null
  private readonly sessionStore: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
  private readonly hosts = new Map<string, RemoteHostConfig>()
  private readonly persistedSecrets = new Map<string, RemoteHostSecret>()
  private readonly memSecrets = new Map<string, RemoteHostSecret>()
  private writeChain: Promise<void> = Promise.resolve()

  private constructor(
    db: IDBDatabase | null,
    sessionStore: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
  ) {
    this.db = db
    this.sessionStore = sessionStore
  }

  static async open(options?: {
    indexedDB?: IDBFactory | null
    dbName?: string
    sessionStorage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
  }): Promise<RemoteHostStore> {
    const factory = options?.indexedDB !== undefined
      ? options.indexedDB
      : (typeof globalThis.indexedDB !== 'undefined' ? globalThis.indexedDB : null)
    const ss = options?.sessionStorage !== undefined
      ? options.sessionStorage
      : (typeof globalThis.sessionStorage !== 'undefined' ? globalThis.sessionStorage : null)
    if (factory === null) {
      return new RemoteHostStore(null, ss)
    }
    const db = await openIdb(factory, options?.dbName ?? REMOTE_DB_NAME)
    const store = new RemoteHostStore(db, ss)
    await store.hydrate()
    return store
  }

  private async hydrate(): Promise<void> {
    if (this.db === null) return
    const [hostEntries, secretEntries] = await Promise.all([
      readAllEntries<RemoteHostConfig>(this.db, STORE_HOSTS),
      readAllEntries<StoredSecret>(this.db, STORE_SECRETS),
    ])
    for (const entry of hostEntries) this.hosts.set(entry.key, entry.value)
    for (const { key, value } of secretEntries) {
      const host = this.hosts.get(key)
      if (host && value.account === account(host)) this.persistedSecrets.set(key, value.secret)
    }
  }

  private enqueueWrite(fn: () => Promise<void>): Promise<void> {
    const next = this.writeChain.then(fn, fn)
    this.writeChain = next.catch(() => {})
    return next
  }

  listHosts(): RemoteHostConfig[] {
    return [...this.hosts.values()].map(h => ({ ...h }))
  }

  getHost(id: string): RemoteHostConfig | null {
    const h = this.hosts.get(id)
    return h ? { ...h } : null
  }

  async saveHost(host: RemoteHostConfig): Promise<RemoteHostConfig> {
    if (host.authMethod === 'tailscale' && host.transport !== 'tailscale') {
      throw new Error('Tailscale SSH authentication requires transport="tailscale"')
    }
    const prev = this.hosts.get(host.id)
    const endpointChanged = prev !== undefined
      && (prev.host !== host.host || prev.port !== host.port || prev.transport !== host.transport)
    if (prev && account(prev) !== account(host)) {
      await this.setHostSecret(host.id, null)
    }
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
    this.persistedSecrets.delete(hostId)
    this.memSecrets.delete(hostId)
    try { this.sessionStore?.removeItem(`${SESSION_SECRET_PREFIX}${hostId}`) } catch { /* ignore */ }
    if (this.db !== null) {
      const db = this.db
      await this.enqueueWrite(async () => {
        await deleteEntry(db, STORE_HOSTS, hostId)
        await deleteEntry(db, STORE_SECRETS, hostId)
      })
    }
  }

  credentialScope(hostId: string): 'browser' | 'tab' | null {
    if (!this.getHostSecret(hostId)) return null
    return this.memSecrets.has(hostId) ? 'tab' : 'browser'
  }

  getHostSecret(hostId: string): RemoteHostSecret | null {
    const host = this.hosts.get(hostId)
    if (!host) return null
    const mem = this.memSecrets.get(hostId)
    if (mem !== undefined) return { ...mem }
    try {
      const raw = this.sessionStore?.getItem(`${SESSION_SECRET_PREFIX}${hostId}`)
      if (raw) {
        const saved = JSON.parse(raw) as StoredSecret
        if (saved?.account === account(host) && saved.secret) {
          this.memSecrets.set(hostId, saved.secret)
          return { ...saved.secret }
        }
        this.sessionStore?.removeItem(`${SESSION_SECRET_PREFIX}${hostId}`)
      }
    } catch { /* ignore */ }
    const persisted = this.persistedSecrets.get(hostId)
    return persisted ? { ...persisted } : null
  }

  async setHostSecret(hostId: string, secret: RemoteHostSecret | null, persist = false): Promise<void> {
    if (secret === null) {
      this.memSecrets.delete(hostId)
      this.persistedSecrets.delete(hostId)
      try { this.sessionStore?.removeItem(`${SESSION_SECRET_PREFIX}${hostId}`) } catch { /* ignore */ }
      if (this.db !== null) {
        const db = this.db
        await this.enqueueWrite(() => deleteEntry(db, STORE_SECRETS, hostId))
      }
      return
    }
    const host = this.hosts.get(hostId)
    if (!host) throw new Error('Unknown SSH host')
    const saved = { account: account(host), secret: { ...secret } }
    if (persist) {
      this.memSecrets.delete(hostId)
      this.persistedSecrets.set(hostId, saved.secret)
      try { this.sessionStore?.removeItem(`${SESSION_SECRET_PREFIX}${hostId}`) } catch { /* ignore */ }
      if (this.db !== null) {
        const db = this.db
        await this.enqueueWrite(() => putEntry(db, STORE_SECRETS, hostId, saved))
      }
    } else {
      this.memSecrets.set(hostId, saved.secret)
      this.persistedSecrets.delete(hostId)
      try {
        this.sessionStore?.setItem(`${SESSION_SECRET_PREFIX}${hostId}`, JSON.stringify(saved))
      } catch { /* The in-memory credential remains usable in this page. */ }
      if (this.db !== null) {
        const db = this.db
        await this.enqueueWrite(() => deleteEntry(db, STORE_SECRETS, hostId))
      }
    }
  }

  async clearAll(): Promise<void> {
    for (const hostId of this.hosts.keys()) {
      try { this.sessionStore?.removeItem(`${SESSION_SECRET_PREFIX}${hostId}`) } catch { /* ignore */ }
    }
    this.hosts.clear()
    this.persistedSecrets.clear()
    this.memSecrets.clear()
    if (this.db !== null) {
      const db = this.db
      await this.enqueueWrite(async () => {
        await Promise.all([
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
