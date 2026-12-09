import { afterEach, describe, expect, it } from 'vitest'
import {
  HOST_PREFERENCES_FILE,
  getEffectiveWispUrl,
  getHostPreferences,
  getHostPreferencesStatus,
  loadHostPreferences,
  resetHostPreferences,
  saveHostPreferences,
  type PreferencesVfs,
} from '../../src/worker/preferences.ts'

const LEGACY_FILE = '/root/.dsh/network.json'

function memoryVfs(initial: Record<string, string> = {}): PreferencesVfs & { files: Map<string, string> } {
  const files = new Map<string, string>(Object.entries(initial))
  return {
    files,
    existsSync: path => files.has(path),
    readFileSync: path => files.get(path)!,
    mkdirSync: () => {},
    writeFileSync: (path, data) => { files.set(path, new TextDecoder().decode(data)) },
    unlinkSync: path => { files.delete(path) },
  }
}

afterEach(() => { resetHostPreferences() })

describe('host preferences', () => {
  it('defaults to the Wisp backend with the built-in relay and the sandbox on', () => {
    loadHostPreferences(memoryVfs())
    expect(getHostPreferences()).toEqual({ networkBackend: 'wisp', wispUrl: null, sandbox: true })
    expect(getHostPreferencesStatus().defaultWispUrl).toBe(getEffectiveWispUrl())
  })

  it('migrates the legacy network.json once and removes it', () => {
    const vfs = memoryVfs({ [LEGACY_FILE]: '{"wispUrl":"https://wisp.example.com"}' })
    loadHostPreferences(vfs)

    expect(getHostPreferences()).toEqual({ networkBackend: 'wisp', wispUrl: 'wss://wisp.example.com/', sandbox: true })
    expect(vfs.files.has(LEGACY_FILE)).toBe(false)
    expect(vfs.files.has(HOST_PREFERENCES_FILE)).toBe(true)
  })

  it('reports a sandbox change and persists it across reloads', () => {
    const vfs = memoryVfs()
    const saved = saveHostPreferences(vfs, { sandbox: false })

    expect(saved.sandboxChanged).toBe(true)
    expect(saved.networkBackendChanged).toBe(false)
    expect(saved.wispUrlChanged).toBe(false)

    loadHostPreferences(vfs)
    expect(getHostPreferences().sandbox).toBe(false)

    expect(saveHostPreferences(vfs, { sandbox: false }).sandboxChanged).toBe(false)
  })

  it('persists a backend change and reloads it', () => {
    const vfs = memoryVfs()
    const change = saveHostPreferences(vfs, { networkBackend: 'tailscale' })

    expect(change.networkBackendChanged).toBe(true)
    expect(change.wispUrlChanged).toBe(false)
    expect(getEffectiveWispUrl()).toBe('')

    loadHostPreferences(vfs)
    expect(getHostPreferences()).toEqual({ networkBackend: 'tailscale', wispUrl: null, sandbox: true })
  })

  it('normalizes a custom Wisp URL and reports only real changes', () => {
    const vfs = memoryVfs()
    const saved = saveHostPreferences(vfs, { wispUrl: 'https://wisp.example.com/v1' })
    expect(saved.wispUrlChanged).toBe(true)
    expect(getEffectiveWispUrl()).toBe('wss://wisp.example.com/v1/')

    const again = saveHostPreferences(vfs, { wispUrl: 'https://wisp.example.com/v1' })
    expect(again.wispUrlChanged).toBe(false)

    const cleared = saveHostPreferences(vfs, { wispUrl: null })
    expect(cleared.wispUrlChanged).toBe(true)
    expect(getEffectiveWispUrl()).toBe('')
  })

  it('accepts and persists EasyTier and rejects invalid values', () => {
    const vfs = memoryVfs()
    const saved = saveHostPreferences(vfs, { networkBackend: 'easytier' })
    expect(saved.networkBackendChanged).toBe(true)
    expect(getHostPreferences().networkBackend).toBe('easytier')

    loadHostPreferences(vfs)
    expect(getHostPreferences().networkBackend).toBe('easytier')

    expect(() => saveHostPreferences(vfs, { networkBackend: 'wireguard' as 'wisp' })).toThrow(/unknown network backend/i)
    expect(() => saveHostPreferences(vfs, { wispUrl: 'ftp://wisp.example.com' })).toThrow()
    expect(getHostPreferences().networkBackend).toBe('easytier')
  })

  it('ignores an unknown backend or an invalid Wisp URL in the stored file', () => {
    loadHostPreferences(memoryVfs({ [HOST_PREFERENCES_FILE]: '{"networkBackend":"wireguard","wispUrl":"nope"}' }))
    expect(getHostPreferences()).toEqual({ networkBackend: 'wisp', wispUrl: null, sandbox: true })
  })

  it('only treats an explicit false as a disabled sandbox', () => {
    loadHostPreferences(memoryVfs({ [HOST_PREFERENCES_FILE]: '{"sandbox":false}' }))
    expect(getHostPreferences().sandbox).toBe(false)

    loadHostPreferences(memoryVfs({ [HOST_PREFERENCES_FILE]: '{"sandbox":"no"}' }))
    expect(getHostPreferences().sandbox).toBe(true)
  })
})
