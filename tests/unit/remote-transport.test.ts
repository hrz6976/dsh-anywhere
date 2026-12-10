import { describe, expect, it } from 'vitest'
import { ACTIVE_HOST_STORAGE_KEY, readActiveHostRef, writeActiveHostRef } from '../../src/remote/types.ts'
import { toRemotePath } from '../../src/page/remote-transport.ts'

describe('active host ref persistence & escape hatch', () => {
  it('reads/writes active host and honors ?host=local emergency override', () => {
    const map = new Map<string, string>()
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v) },
      removeItem: (k: string) => { map.delete(k) },
    }

    expect(readActiveHostRef(storage, '')).toEqual({ kind: 'local' })

    writeActiveHostRef({ kind: 'remote', hostId: 'box-1' }, storage)
    expect(map.get(ACTIVE_HOST_STORAGE_KEY)).toBe('remote:box-1')
    expect(readActiveHostRef(storage, '')).toEqual({ kind: 'remote', hostId: 'box-1' })

    // Emergency escape hatch forces Local Mode even when remote is saved.
    expect(readActiveHostRef(storage, '?host=local')).toEqual({ kind: 'local' })

    writeActiveHostRef({ kind: 'local' }, storage)
    expect(readActiveHostRef(storage, '')).toEqual({ kind: 'local' })
  })

  it('normalizes relative and same-origin URLs to remote paths', () => {
    expect(toRemotePath('api/sessions.list?limit=10', 'https://dsh-anywhere.dpsk.dev/')).toBe('/api/sessions.list?limit=10')
    expect(toRemotePath('/plugins/foo/client.js?rev=1', 'https://dsh-anywhere.dpsk.dev/')).toBe('/plugins/foo/client.js?rev=1')
    expect(toRemotePath('https://dsh-anywhere.dpsk.dev/api/remote.mux', 'https://dsh-anywhere.dpsk.dev/')).toBe('/api/remote.mux')
  })
})
