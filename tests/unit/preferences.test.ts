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

describe('host preferences', async () => {
  it('defaults to the Wisp backend with the built-in relay', async () => {
    loadHostPreferences(memoryVfs())
    expect(getHostPreferences()).toEqual({ networkBackend: 'wisp', wispUrl: null })
    expect(getHostPreferencesStatus().defaultWispUrl).toBe(getEffectiveWispUrl())
  })

  it('keeps the previous configuration after write or flush errors', async () => {
    const vfs = memoryVfs()
    await saveHostPreferences(vfs, { networkBackend: 'tailscale' })
    let calls = 0
    await expect(saveHostPreferences(vfs, { networkBackend: 'wisp' }, async () => {
      expect(getHostPreferences().networkBackend).toBe('tailscale')
      if (!calls++) throw new Error('disk full')
    })).rejects.toThrow('disk full')
    expect(calls).toBe(2)
    loadHostPreferences(vfs)
    expect(getHostPreferences().networkBackend).toBe('tailscale')
    vfs.writeFileSync = () => { throw new Error('readonly') }
    await expect(saveHostPreferences(vfs, { networkBackend: 'easytier' })).rejects.toThrow('readonly')
    expect(getHostPreferences().networkBackend).toBe('tailscale')
  })

  it('keeps network preferences and drops the retired sandbox setting on save', async () => {
    const vfs = memoryVfs({ [HOST_PREFERENCES_FILE]: '{"networkBackend":"tailscale","sandbox":false}' })
    loadHostPreferences(vfs)
    expect(getHostPreferences()).toEqual({ networkBackend: 'tailscale', wispUrl: null })
    await saveHostPreferences(vfs, { networkBackend: 'wisp' })
    expect(JSON.parse(vfs.files.get(HOST_PREFERENCES_FILE)!)).toEqual({ networkBackend: 'wisp', wispUrl: null })
  })

  it('persists a backend change and reloads it', async () => {
    const vfs = memoryVfs()
    const change = await saveHostPreferences(vfs, { networkBackend: 'tailscale' })

    expect(change.networkBackendChanged).toBe(true)
    expect(change.wispUrlChanged).toBe(false)
    expect(getEffectiveWispUrl()).toBe('')

    loadHostPreferences(vfs)
    expect(getHostPreferences()).toEqual({ networkBackend: 'tailscale', wispUrl: null })
  })

  it('normalizes a custom Wisp URL and reports only real changes', async () => {
    const vfs = memoryVfs()
    const saved = await saveHostPreferences(vfs, { wispUrl: 'https://wisp.example.com/v1' })
    expect(saved.wispUrlChanged).toBe(true)
    expect(getEffectiveWispUrl()).toBe('wss://wisp.example.com/v1/')

    const again = await saveHostPreferences(vfs, { wispUrl: 'https://wisp.example.com/v1' })
    expect(again.wispUrlChanged).toBe(false)

    const cleared = await saveHostPreferences(vfs, { wispUrl: null })
    expect(cleared.wispUrlChanged).toBe(true)
    expect(getEffectiveWispUrl()).toBe('')
  })

  it('accepts and persists EasyTier and rejects invalid values', async () => {
    const vfs = memoryVfs()
    const saved = await saveHostPreferences(vfs, { networkBackend: 'easytier' })
    expect(saved.networkBackendChanged).toBe(true)
    expect(getHostPreferences().networkBackend).toBe('easytier')

    loadHostPreferences(vfs)
    expect(getHostPreferences().networkBackend).toBe('easytier')

    await expect(saveHostPreferences(vfs, { networkBackend: 'wireguard' as 'wisp' })).rejects.toThrow(/unknown network backend/i)
    await expect(saveHostPreferences(vfs, { wispUrl: 'ftp://wisp.example.com' })).rejects.toThrow()
    expect(getHostPreferences().networkBackend).toBe('easytier')
  })

  it('disables proxy traffic on malformed settings until repaired', async () => {
    loadHostPreferences(memoryVfs({ [HOST_PREFERENCES_FILE]: '{"networkBackend":"wireguard","wispUrl":"nope"}' }))
    expect(getHostPreferencesStatus().networkError).toBeTruthy()
    expect(getEffectiveWispUrl()).toBe('')
    await saveHostPreferences(memoryVfs(), { networkBackend: 'wisp' })
    expect(getHostPreferencesStatus().networkError).toBeNull()
  })
})
