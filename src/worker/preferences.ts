/**
 * dsh-browser host preferences: the Settings-selected public network backend and Wisp endpoint.
 *
 * Persisted in the host OPFS at `/root/.dsh/dsh-browser.json`. The legacy `/root/.dsh/network.json`
 * (`{ wispUrl }`) is migrated once and removed, so existing installs keep their proxy URL.
 */
import {
  normalizeCustomWispUrl,
  resolveWispUrl,
  type HostPreferences,
  type HostPreferencesPatch,
  type HostPreferencesStatus,
  type NetworkBackendKind,
} from '../shared/protocol.ts'
import { DSH_HOME } from './opfs-vfs.ts'

export const HOST_PREFERENCES_FILE = `${DSH_HOME}/dsh-browser.json`
const LEGACY_NETWORK_CONFIG_FILE = `${DSH_HOME}/network.json`

export interface PreferencesVfs {
  existsSync(path: string): boolean
  readFileSync(path: string): Uint8Array | string
  mkdirSync(path: string, options?: { recursive?: boolean }): void
  writeFileSync(path: string, data: Uint8Array, options?: { mode?: number }): void
  unlinkSync(path: string): void
}

const DEFAULT_PREFERENCES: HostPreferences = { networkBackend: 'wisp', wispUrl: null, sandbox: true }

let preferences: HostPreferences = DEFAULT_PREFERENCES

function defaultWispUrl(): string {
  return typeof self !== 'undefined' && typeof self.location?.origin === 'string'
    ? resolveWispUrl(self.location.origin)
    : ''
}

function readText(vfs: PreferencesVfs, path: string): string | null {
  if (!vfs.existsSync(path)) return null
  try {
    const raw = vfs.readFileSync(path)
    return typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
  } catch {
    return null
  }
}

function isBackend(value: unknown): value is NetworkBackendKind {
  return value === 'wisp' || value === 'tailscale' || value === 'easytier'
}

/** Parse a preferences object, dropping unknown or not-yet-implemented backends to the default. */
function parsePreferences(text: string): HostPreferences {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return DEFAULT_PREFERENCES
  }
  if (parsed === null || typeof parsed !== 'object') return DEFAULT_PREFERENCES
  const record = parsed as { networkBackend?: unknown; wispUrl?: unknown; sandbox?: unknown }
  const backend = isBackend(record.networkBackend) && record.networkBackend !== 'easytier'
    ? record.networkBackend
    : 'wisp'
  let wispUrl: string | null = null
  if (typeof record.wispUrl === 'string') {
    try {
      wispUrl = normalizeCustomWispUrl(record.wispUrl)
    } catch {
      wispUrl = null
    }
  }
  return { networkBackend: backend, wispUrl, sandbox: record.sandbox !== false }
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
  return preferences.wispUrl ?? defaultWispUrl()
}

export function getHostPreferencesStatus(): HostPreferencesStatus {
  return {
    ...preferences,
    effectiveWispUrl: getEffectiveWispUrl(),
    defaultWispUrl: defaultWispUrl(),
  }
}

/** Hydrate preferences from OPFS before the host boots, migrating the legacy `network.json`. */
export function loadHostPreferences(vfs: PreferencesVfs): void {
  preferences = DEFAULT_PREFERENCES
  const current = readText(vfs, HOST_PREFERENCES_FILE)
  if (current !== null) {
    preferences = parsePreferences(current)
    return
  }
  const legacy = readText(vfs, LEGACY_NETWORK_CONFIG_FILE)
  if (legacy !== null) {
    preferences = parsePreferences(legacy)
    try { writePreferences(vfs, preferences) } catch { /* keep the in-memory value */ }
    try { vfs.unlinkSync(LEGACY_NETWORK_CONFIG_FILE) } catch { /* ignore */ }
  }
}

export interface HostPreferencesChange {
  readonly preferences: HostPreferences
  readonly networkBackendChanged: boolean
  readonly wispUrlChanged: boolean
  readonly sandboxChanged: boolean
}

/** Validate, persist and return a preferences patch. Throws on an invalid backend or Wisp URL. */
export function saveHostPreferences(vfs: PreferencesVfs, patch: HostPreferencesPatch): HostPreferencesChange {
  let networkBackend = preferences.networkBackend
  if (patch.networkBackend !== undefined) {
    if (patch.networkBackend === 'easytier') {
      throw new Error('EasyTier is not available yet.')
    }
    if (!isBackend(patch.networkBackend)) {
      throw new Error(`Unknown network backend "${String(patch.networkBackend)}"`)
    }
    networkBackend = patch.networkBackend
  }
  const wispUrl = patch.wispUrl !== undefined
    ? normalizeCustomWispUrl(patch.wispUrl)
    : preferences.wispUrl
  const sandbox = patch.sandbox ?? preferences.sandbox

  const next: HostPreferences = { networkBackend, wispUrl, sandbox }
  const networkBackendChanged = next.networkBackend !== preferences.networkBackend
  const wispUrlChanged = next.wispUrl !== preferences.wispUrl
  const sandboxChanged = next.sandbox !== preferences.sandbox
  preferences = next
  writePreferences(vfs, next)
  return { preferences: next, networkBackendChanged, wispUrlChanged, sandboxChanged }
}

/** Reset in-memory preferences (used when browser storage is cleared). */
export function resetHostPreferences(): void {
  preferences = DEFAULT_PREFERENCES
}
