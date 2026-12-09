import { describe, expect, it } from 'vitest'
import { TailscaleStateStore } from '../../src/worker/tailscale/state-store.ts'
import type { RemoteHostConfig } from '../../src/worker/tailscale/protocol.ts'

/** Minimal in-memory IDBFactory mock verifying real IndexedDB hydration & persistence paths. */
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
    objectStoreNames: {
      contains: (name: string) => stores.has(name),
    },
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

describe('TailscaleStateStore', () => {
  const sampleHost: RemoteHostConfig = {
    id: 'box-1',
    label: 'Dev Box',
    host: 'devbox.tail.ts.net',
    port: 22,
    username: 'alice',
    authMethod: 'tailscale',
    mode: 'managed',
  }

  it('hydrates sync IPN state, persists writes, and survives reopen', async () => {
    const idb = createFakeIndexedDB()
    const store1 = await TailscaleStateStore.open({ indexedDB: idb.factory })
    const goAdapter = store1.asGoStateStorage()

    expect(goAdapter.getState('_machinekey')).toBe('')
    goAdapter.setState('_machinekey', 'deadbeef')
    expect(goAdapter.getState('_machinekey')).toBe('deadbeef')
    await store1.setConfig({ hostname: 'my-browser', exitNodeId: 'node-9', routeBrowserFetchThroughExitNode: true })
    await store1.saveHost(sampleHost)
    await store1.setHostPin('box-1', 'ssh-ed25519', 'SHA256:abc123')
    await store1.flush()
    store1.close()

    const store2 = await TailscaleStateStore.open({ indexedDB: idb.factory })
    expect(store2.getIpnState('_machinekey')).toBe('deadbeef')
    expect(store2.getConfig()).toEqual({
      hostname: 'my-browser',
      exitNodeId: 'node-9',
      routeBrowserFetchThroughExitNode: true,
    })
    expect(store2.getHost('box-1')?.hostKeyFingerprint).toBe('SHA256:abc123')
  })

  it('invalidates TOFU pin when host or port changes', async () => {
    const idb = createFakeIndexedDB()
    const store = await TailscaleStateStore.open({ indexedDB: idb.factory })
    await store.saveHost(sampleHost)
    await store.setHostPin('box-1', 'ssh-ed25519', 'SHA256:abc123')
    expect(store.getHost('box-1')?.hostKeyFingerprint).toBe('SHA256:abc123')

    await store.saveHost({ ...sampleHost, port: 2222 })
    expect(store.getHost('box-1')?.hostKeyFingerprint).toBeUndefined()
    expect(store.getHost('box-1')?.hostKeyType).toBeUndefined()
  })

  it('keeps host secrets in RAM by default and only persists when persist=true', async () => {
    const idb = createFakeIndexedDB()
    const store1 = await TailscaleStateStore.open({ indexedDB: idb.factory })
    await store1.saveHost(sampleHost)
    await store1.setHostSecret('box-1', { password: 'ephemeral-password' }, false)
    expect(store1.getHostSecret('box-1')?.password).toBe('ephemeral-password')
    expect(idb.dump('secrets').size).toBe(0)

    await store1.setHostSecret('box-1', { password: 'saved-password' }, true)
    expect(idb.dump('secrets').size).toBe(1)
    store1.close()

    const store2 = await TailscaleStateStore.open({ indexedDB: idb.factory })
    expect(store2.getHostSecret('box-1')?.password).toBe('saved-password')

    await store2.clearAll()
    expect(store2.listHosts()).toEqual([])
    expect(store2.getHostSecret('box-1')).toBeNull()
    expect(idb.dump('secrets').size).toBe(0)
    expect(idb.dump('ipn_state').size).toBe(0)
  })
})
