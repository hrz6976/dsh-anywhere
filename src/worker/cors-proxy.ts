/**
 * Optional per-provider CORS proxy registry for LLM API endpoints that lack CORS headers.
 *
 * Persisted in `/dsh/home/cors-proxy.json` (which `opfs-mirror.ts` mirrors to OPFS automatically
 * and `resetStorage` clears). Loaded during pre-boot hydration so the very first model listing or
 * inference request from a configured provider routes through `/_relay/fetch`.
 */
import type { MemoryVfs } from '#dsh-runtime/index.ts'
import { DEFAULT_ROOT } from '#dsh-runtime/image-layout.ts'

const CORS_PROXY_FILE = 'home/cors-proxy.json'

/**
 * Fallback origins for built-in providers whose catalog entry carries no provider-level
 * `defaultBaseURL` (their endpoints live per-model in the catalog, or default in the adapter).
 */
const DEFAULT_PROVIDER_ORIGINS: Readonly<Record<string, string>> = {
  'deepseek-official': 'https://api.deepseek.com/anthropic',
  'opencode': 'https://opencode.ai',
  'opencode-go': 'https://opencode.ai',
  'typesafe': 'https://api.typesafe.ai',
}

/** Provider id → configured baseURL while CORS proxy is enabled for that provider. */
const entries = new Map<string, string>()
/** Origins currently routed through `/_relay/fetch`. */
const proxiedOrigins = new Set<string>()

function rebuildOrigins(): void {
  proxiedOrigins.clear()
  for (const baseURL of entries.values()) {
    try {
      const parsed = new URL(baseURL)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        proxiedOrigins.add(parsed.origin)
      }
    } catch {
      // Ignore malformed stored entries.
    }
  }
}

function filePath(root = DEFAULT_ROOT): string {
  return `${root.replace(/\/+$/, '')}/${CORS_PROXY_FILE}`
}

/** Load persisted CORS proxy entries from the hydrated VFS before Cordis boots. */
export function loadCorsProxyState(vfs: MemoryVfs, root = DEFAULT_ROOT): void {
  entries.clear()
  const path = filePath(root)
  if (!vfs.existsSync(path)) {
    rebuildOrigins()
    return
  }
  try {
    const raw = new TextDecoder().decode(vfs.readFileSync(path) as Uint8Array)
    const parsed = JSON.parse(raw) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [provider, baseURL] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof baseURL === 'string' && baseURL.trim().length > 0) {
          entries.set(provider, baseURL.trim())
        }
      }
    }
  } catch {
    // Corrupt file: start clean rather than blocking boot.
  }
  rebuildOrigins()
}

/** Clear in-memory state (used when storage is reset). */
export function resetCorsProxyState(): void {
  entries.clear()
  proxiedOrigins.clear()
}

/** Whether CORS proxy bypass is enabled for the given provider id. */
export function isCorsProxyEnabled(provider: string): boolean {
  return entries.has(provider)
}

/** Whether requests to `origin` should be routed through `/_relay/fetch`. */
export function shouldProxyOrigin(origin: string): boolean {
  return proxiedOrigins.has(origin)
}

/** Enable (with `baseURL` or known default) or disable CORS proxy bypass for `provider` and persist to VFS. */
export function setCorsProxyState(
  vfs: MemoryVfs,
  provider: string,
  enabled: boolean,
  baseURL?: string | null,
  root = DEFAULT_ROOT,
): boolean {
  if (!enabled) {
    entries.delete(provider)
  } else {
    const resolved = baseURL?.trim() || DEFAULT_PROVIDER_ORIGINS[provider] || ''
    if (resolved === '') {
      throw new Error(`dsh-browser: specify an API Base URL to enable CORS proxy for "${provider}"`)
    }
    let parsed: URL
    try {
      parsed = new URL(resolved)
    } catch {
      throw new Error(`dsh-browser: invalid CORS proxy baseURL "${resolved}"`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`dsh-browser: unsupported CORS proxy protocol "${parsed.protocol}"`)
    }
    entries.set(provider, resolved)
  }
  rebuildOrigins()
  const path = filePath(root)
  const dir = path.slice(0, path.lastIndexOf('/'))
  vfs.mkdirSync(dir, { recursive: true })
  const bytes = new TextEncoder().encode(`${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`)
  vfs.writeFileSync(path, bytes, { mode: 0o644 })
  return entries.has(provider)
}
