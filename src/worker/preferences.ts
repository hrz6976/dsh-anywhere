import {
  IOS_APP,
  normalizeCustomWispUrl,
  resolveWispUrl,
  type HostPreferences,
  type HostPreferencesPatch,
  type HostPreferencesStatus,
  type NetworkBackendKind,
} from '../shared/protocol.ts'
import { DSH_HOME } from './opfs-vfs.ts'

export const HOST_PREFERENCES_FILE = `${DSH_HOME}/dsh-browser.json`
let networkError: string | null = null

export interface PreferencesVfs {
  existsSync(path: string): boolean
  readFileSync(path: string): Uint8Array | string
  mkdirSync(path: string, options?: { recursive?: boolean }): void
  writeFileSync(path: string, data: Uint8Array, options?: { mode?: number }): void
  unlinkSync(path: string): void
}

const DEFAULT_PREFERENCES: HostPreferences = { networkBackend: 'wisp', wispUrl: null }

let preferences: HostPreferences = DEFAULT_PREFERENCES

function defaultWispUrl(): string {
  return typeof self !== 'undefined' && typeof self.location?.origin === 'string'
    ? resolveWispUrl(self.location.origin)
    : ''
}

function readText(vfs: PreferencesVfs, path: string): string | null {
  if (!vfs.existsSync(path)) return null
  const raw = vfs.readFileSync(path)
  return typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
}

function isBackend(value: unknown): value is NetworkBackendKind {
  return value === 'wisp' || value === 'tailscale' || value === 'easytier'
}

function parsePreferences(text: string): HostPreferences {
  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid browser preferences')
  const { networkBackend = 'wisp', wispUrl = null } = value as Partial<HostPreferences>
  if (!isBackend(networkBackend)) throw new Error('Invalid network backend')
  if (wispUrl !== null && typeof wispUrl !== 'string') throw new Error('Invalid Wisp URL')
  return { networkBackend, wispUrl: normalizeCustomWispUrl(wispUrl) }
}

function writePreferences(vfs: PreferencesVfs, next: HostPreferences): void {
  vfs.mkdirSync(DSH_HOME, { recursive: true })
  const bytes = new TextEncoder().encode(`${JSON.stringify(next, null, 2)}\n`)
  vfs.writeFileSync(HOST_PREFERENCES_FILE, bytes, { mode: 0o644 })
}

export function getHostPreferences(): HostPreferences {
  return { ...preferences }
}

/** The Wisp endpoint in effect: the custom URL when set, otherwise the built-in relay. */
export function getEffectiveWispUrl(): string {
  if (networkError) return ''
  return preferences.wispUrl ?? defaultWispUrl()
}

export function getHostPreferencesStatus(): HostPreferencesStatus {
  return {
    ...preferences,
    networkError,
    effectiveWispUrl: getEffectiveWispUrl(),
    defaultWispUrl: defaultWispUrl(),
  }
}

export function loadHostPreferences(vfs: PreferencesVfs): void {
  resetHostPreferences()
  // Never apply a saved external exit or custom Wisp address in the iPhone app.
  if (IOS_APP) return
  try {
    const text = readText(vfs, HOST_PREFERENCES_FILE)
    if (text !== null) preferences = parsePreferences(text)
  } catch (error) {
    networkError = String(error)
  }
}

export interface HostPreferencesChange {
  readonly preferences: HostPreferences
  readonly networkBackendChanged: boolean
  readonly wispUrlChanged: boolean
}

/** Validate, persist and return a preferences patch. Throws on an invalid backend or Wisp URL. */
let saving = Promise.resolve()
export function saveHostPreferences(vfs: PreferencesVfs, patch: HostPreferencesPatch, flush: () => Promise<void> = async () => {}) {
  const update = saving.then(() => persist(vfs, patch, flush))
  saving = update.then(() => {}, () => {})
  return update
}

async function persist(vfs: PreferencesVfs, patch: HostPreferencesPatch, flush: () => Promise<void>): Promise<HostPreferencesChange> {
  if (IOS_APP) throw new Error('The iPhone app uses its built-in network connection')
  if (networkError && patch.networkBackend === undefined && patch.wispUrl === undefined) throw new Error(networkError)
  let networkBackend = preferences.networkBackend
  if (patch.networkBackend !== undefined) {
    if (!isBackend(patch.networkBackend)) {
      throw new Error(`Unknown network backend "${String(patch.networkBackend)}"`)
    }
    networkBackend = patch.networkBackend
  }
  const wispUrl = patch.wispUrl !== undefined
    ? normalizeCustomWispUrl(patch.wispUrl)
    : preferences.wispUrl

  const next: HostPreferences = { networkBackend, wispUrl }
  const networkBackendChanged = next.networkBackend !== preferences.networkBackend
  const wispUrlChanged = !!networkError || next.wispUrl !== preferences.wispUrl
  const previous = readText(vfs, HOST_PREFERENCES_FILE)
  try {
    writePreferences(vfs, next)
    await flush()
  } catch (error) {
    try {
      if (previous !== null) vfs.writeFileSync(HOST_PREFERENCES_FILE, new TextEncoder().encode(previous))
      else if (vfs.existsSync(HOST_PREFERENCES_FILE)) vfs.unlinkSync(HOST_PREFERENCES_FILE)
      await flush()
    } catch (restore) {
      throw new Error(`Saving preferences failed (${error}). Restoring the previous file also failed (${restore}).`)
    }
    throw error
  }
  networkError = null
  preferences = next
  return { preferences: next, networkBackendChanged, wispUrlChanged }
}

/** Reset in-memory preferences (used when browser storage is cleared). */
export function resetHostPreferences(): void {
  networkError = null
  preferences = DEFAULT_PREFERENCES
}
