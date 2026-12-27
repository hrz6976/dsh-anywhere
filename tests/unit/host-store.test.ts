import { describe, expect, it } from 'vitest'
import { RemoteHostStore } from '../../src/remote/host-store.ts'
import type { RemoteHostConfig } from '../../src/remote/types.ts'

function createFakeIndexedDB(): { factory: IDBFactory; dump: (store: string) => Map<string, unknown> } {
  const stores = new Map<string, Map<string, unknown>>()

  const makeReq = <T>(run: () => T): IDBRequest<T> => {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    }
    queueMicrotask(() => {
      try {
        req.result = run()
        if (typeof req.onsuccess === 'function') (req.onsuccess as () => void)()
      } catch (err) {
        req.error = err
        if (typeof req.onerror === 'function') (req.onerror as () => void)()
      }
    })
    return req as unknown as IDBRequest<T>
  }

  const db = {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore: (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map())
      return {} as IDBObjectStore
    },
    transaction: (storeName: string) => {
      const map = stores.get(storeName)!
      const tx: Record<string, unknown> = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        error: null,
        objectStore: () => ({
          getAll: () => makeReq(() => [...map.values()]),
          put: (entry: { key: string; value: unknown }) => {
            map.set(entry.key, entry)
            queueMicrotask(() => { if (typeof tx.oncomplete === 'function') (tx.oncomplete as () => void)() })
          },
          delete: (key: string) => {
            map.delete(key)
            queueMicrotask(() => { if (typeof tx.oncomplete === 'function') (tx.oncomplete as () => void)() })
          },
          clear: () => {
            map.clear()
            queueMicrotask(() => { if (typeof tx.oncomplete === 'function') (tx.oncomplete as () => void)() })
          },
        }),
      }
      return tx as unknown as IDBTransaction
    },
    close: () => {},
  } as unknown as IDBDatabase

  const factory = {
    open: () => {
      const req: Record<string, unknown> = {
        result: db,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      }
      queueMicrotask(() => {
        if (typeof req.onupgradeneeded === 'function') (req.onupgradeneeded as () => void)()
        if (typeof req.onsuccess === 'function') (req.onsuccess as () => void)()
      })
      return req as unknown as IDBOpenDBRequest
    },
  } as unknown as IDBFactory

  return {
    factory,
    dump: (store: string) => stores.get(store) ?? new Map(),
  }
}

function createFakeSessionStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const data = new Map<string, string>()
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => { data.set(k, v) },
    removeItem: (k) => { data.delete(k) },
  }
}

describe('RemoteHostStore', () => {
  const wispHost: RemoteHostConfig = {
    id: 'wisp-1',
    label: 'Public Server',
    transport: 'auto',
    host: 'ssh.example.com',
    port: 22,
    username: 'alice',
    authMethod: 'password',
  }

  it('persists hosts and TOFU pins, invalidating pin on host/port/transport change', async () => {
    const idb = createFakeIndexedDB()
    const store1 = await RemoteHostStore.open({ indexedDB: idb.factory, sessionStorage: null })
    await store1.saveHost(wispHost)
    await store1.setHostPin('wisp-1', 'ssh-ed25519', 'SHA256:pin1')
    store1.close()

    const store2 = await RemoteHostStore.open({ indexedDB: idb.factory, sessionStorage: null })
    expect(store2.getHost('wisp-1')?.hostKeyFingerprint).toBe('SHA256:pin1')

    await store2.saveHost({ ...wispHost, port: 2222 })
    expect(store2.getHost('wisp-1')?.hostKeyFingerprint).toBeUndefined()
  })

  it('does not reuse a saved credential after changing account or address', async () => {
    const store = await RemoteHostStore.open({ indexedDB: null, sessionStorage: null })
    await store.saveHost(wispHost)
    for (const patch of [{ username: 'root' }, { host: 'another.example' }]) {
      await store.setHostSecret(wispHost.id, { password: 'old' })
      await store.saveHost({ ...wispHost, ...patch })
      expect(store.getHostSecret(wispHost.id)).toBeNull()
    }
  })

  it('rejects authMethod=tailscale when transport is automatic', async () => {
    const store = await RemoteHostStore.open({ indexedDB: null, sessionStorage: null })
    await expect(store.saveHost({ ...wispHost, authMethod: 'tailscale' })).rejects.toThrow(/transport="tailscale"/)
  })

  it('drops a tab credential on reload if another tab repointed the host', async () => {
    const { factory: indexedDB } = createFakeIndexedDB()
    const sessionStorage = createFakeSessionStorage()
    const tab = await RemoteHostStore.open({ indexedDB, sessionStorage })
    await tab.saveHost(wispHost)
    await tab.setHostSecret(wispHost.id, { password: 'original' })
    await tab.setHostPin(wispHost.id, 'ssh-ed25519', 'SHA256:pin')
    const other = await RemoteHostStore.open({ indexedDB, sessionStorage: createFakeSessionStorage() })
    await other.saveHost({ ...wispHost, host: 'different.example.com' })
    const reloaded = await RemoteHostStore.open({ indexedDB, sessionStorage })
    expect(reloaded.getHostSecret(wispHost.id)).toBeNull()
    expect(reloaded.credentialScope(wispHost.id)).toBeNull()
  })

  it('ignores a persistent credential written by a stale tab after an account change', async () => {
    const { factory: indexedDB } = createFakeIndexedDB()
    const open = () => RemoteHostStore.open({ indexedDB, sessionStorage: null })
    const first = await open()
    await first.saveHost(wispHost)
    const second = await open()
    await second.saveHost({ ...wispHost, username: 'bob' })
    await first.setHostSecret(wispHost.id, { password: 'alice-only' }, true)
    const reloaded = await open()
    expect(reloaded.getHost(wispHost.id)?.username).toBe('bob')
    expect(reloaded.getHostSecret(wispHost.id)).toBeNull()
  })

  it('stores ephemeral secrets in sessionStorage and persisted secrets in IndexedDB', async () => {
    const idb = createFakeIndexedDB()
    const ss = createFakeSessionStorage()
    const store1 = await RemoteHostStore.open({ indexedDB: idb.factory, sessionStorage: ss })
    await store1.saveHost(wispHost)

    await store1.setHostSecret('wisp-1', { password: 'tab-only-password' }, false)
    expect(idb.dump('secrets').size).toBe(0)
    store1.close()

    // Reopening in the same tab (same sessionStorage) still reads the ephemeral secret.
    const storeSameTab = await RemoteHostStore.open({ indexedDB: idb.factory, sessionStorage: ss })
    expect(storeSameTab.credentialScope('wisp-1')).toBe('tab')
    expect(storeSameTab.getHostSecret('wisp-1')?.password).toBe('tab-only-password')

    // Reopening in a new tab (fresh sessionStorage) sees no ephemeral secret.
    const storeNewTab = await RemoteHostStore.open({ indexedDB: idb.factory, sessionStorage: createFakeSessionStorage() })
    expect(storeNewTab.credentialScope('wisp-1')).toBe(null)
    expect(storeNewTab.getHostSecret('wisp-1')).toBeNull()

    // Persisting writes to IndexedDB so a new tab sees it.
    await storeSameTab.setHostSecret('wisp-1', { password: 'persisted-password' }, true)
    expect(idb.dump('secrets').size).toBe(1)
    const storePersisted = await RemoteHostStore.open({ indexedDB: idb.factory, sessionStorage: createFakeSessionStorage() })
    expect(storePersisted.credentialScope('wisp-1')).toBe('browser')
    expect(storePersisted.getHostSecret('wisp-1')?.password).toBe('persisted-password')
  })
})
