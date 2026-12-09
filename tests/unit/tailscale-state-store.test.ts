import { describe, expect, it } from 'vitest'
import { TailscaleStateStore } from '../../src/worker/tailscale/state-store.ts'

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
  it('hydrates sync IPN state, persists writes, survives reopen, and clears cleanly', async () => {
    const idb = createFakeIndexedDB()
    const store1 = await TailscaleStateStore.open({ indexedDB: idb.factory })
    const goAdapter = store1.asGoStateStorage()

    expect(goAdapter.getState('_machinekey')).toBe('')
    goAdapter.setState('_machinekey', 'deadbeef')
    expect(goAdapter.getState('_machinekey')).toBe('deadbeef')
    await store1.setConfig({ hostname: 'my-browser', exitNodeId: 'node-9', routeBrowserFetchThroughExitNode: true })
    await store1.flush()
    store1.close()

    const store2 = await TailscaleStateStore.open({ indexedDB: idb.factory })
    expect(store2.getIpnState('_machinekey')).toBe('deadbeef')
    expect(store2.getConfig()).toEqual({
      hostname: 'my-browser',
      exitNodeId: 'node-9',
      routeBrowserFetchThroughExitNode: true,
    })

    await store2.clearAll()
    expect(store2.hasIpnState()).toBe(false)
    expect(idb.dump('ipn_state').size).toBe(0)
  })
})
