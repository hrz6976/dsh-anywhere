/**
 * Wire contract between the page (`src/page/*`) and the host Worker (`src/worker/*`) for the
 * dsh-browser control channel. The upstream WorkerTunnel stays untouched; this channel rides a
 * separate MessagePort handed over in the very first `dsh-browser-ctrl` frame.
 */

/** First frame the page posts to the Worker, before upstream's `init` frame. */
export interface ControlHandshake {
  readonly t: 'dsh-browser-ctrl'
  readonly port: MessagePort
  readonly config: BrowserHostConfig
  readonly memoryMiB: number
}

/** Page-decided settings the Worker needs before boot. */
export interface BrowserHostConfig {
  readonly easyTierCidr?: string
  /**
   * Loopback origin handed to DeepSeek as the OAuth `redirect_uri` origin when the page itself is
   * not served from loopback HTTP (for example GitHub Pages or an iPhone Home Screen app).
   * `null` keeps the page origin.
   */
  readonly loopbackCallbackOrigin: string | null
}

export interface ControlRequest {
  readonly id: number
  readonly op: string
  readonly payload?: unknown
}

export type ControlResponse =
  | { readonly id: number; readonly ok: true; readonly result: unknown }
  | { readonly id: number; readonly ok: false; readonly error: string }

export interface ComponentDownload {
  readonly loaded: number
  readonly total?: number
  readonly installing?: boolean
}

/** Unsolicited Worker → page notifications on the control port. */
export type ControlEvent =
  | { readonly event: 'vm-component'; readonly name: string; readonly progress: ComponentDownload | null }
  | { readonly event: 'local-mount-denied'; readonly id: string }
  | { readonly event: 'ssh-terminal'; readonly workspace: string; readonly cols: number; readonly rows: number; readonly io: MessagePort; readonly reply: MessagePort }
  | { readonly event: 'ssh-command'; readonly workspace: string; readonly command: string; readonly reply: MessagePort }
  | { readonly event: 'boot'; readonly phase: 'storage' | 'download' | 'unpack' | 'restore' | 'host'; readonly bytes?: number }
  | { readonly event: 'vm-asset'; readonly asset: 'kernel' | 'alpine'; readonly state: 'loading' | 'cached' | 'ready' | 'failed'; readonly loaded: number; readonly total: number }
  | { readonly event: 'boot-error' | 'storage-error'; readonly message: string }
  | { readonly event: 'account-sign-in-started'; readonly callbackOrigin: string; readonly rewritten: boolean }

export interface StorageStatus {
  readonly backend: 'opfs'
  readonly usage: { files: number; directories: number; bytes: number } | null
}

/** Public egress a dsh-browser host may use. */
export type NetworkBackendKind = 'wisp' | 'tailscale' | 'easytier'

/** Host-side preferences persisted in `/root/.dsh/dsh-browser.json`. */
export interface HostPreferences {
  readonly networkBackend: NetworkBackendKind
  /** Custom Wisp endpoint; `null` uses the built-in relay. */
  readonly wispUrl: string | null
}

/** Preferences plus the resolved Wisp endpoints the Settings UI displays. */
export interface HostPreferencesStatus extends HostPreferences {
  readonly networkError: string | null
  readonly effectiveWispUrl: string
  readonly defaultWispUrl: string
}

export interface HostPreferencesPatch {
  readonly networkBackend?: NetworkBackendKind
  readonly wispUrl?: string | null
}

export interface WorkspaceFile {
  readonly path: string
  readonly bytes: Uint8Array
}

export const VM_ASSET_CACHE = 'dsh-linux-assets-v1'

export interface PackagePaths {
  commands: string[]
  links: string[]
}

export type ToolPackages = Record<string, PackagePaths & { url: string; bytes: number; sha256: string }>

export interface FontAsset {
  readonly url: string
  readonly sha256: string
}

export interface RuntimeFonts {
  readonly base: FontAsset
  readonly faces: readonly { name: string; family: string; asset?: FontAsset }[]
}

export interface DistroManifest {
  readonly fonts: RuntimeFonts
  readonly distrosBase?: string
  readonly edge: string
  readonly edgeBytes: number
  readonly kernel: string
  readonly kernelBytes: number
  readonly coreBytes: number
  readonly core: string
  readonly index: string
  readonly prefetch: Readonly<Record<string, { files: readonly string[]; bytes: number }>>
  readonly ffmpeg: {
    readonly coreJs: string
    readonly wasm: string
  }
  readonly libreoffice: {
    readonly wasm: string
    readonly loader: string
    readonly metadata: string
    readonly data: string
    readonly version: string
    readonly programDirectory: string
  }
  readonly onnx: Readonly<Record<'jspi' | 'asyncify', { wasm: string; bytes: number }>>
  readonly tailscale: {
    readonly wasm: string
    readonly wasmBytes: number
  }
  readonly easytier: {
    readonly wasm: string
    readonly wasmBytes: number
  }
  readonly ssh: {
    readonly wasm: string
    readonly wasmBytes: number
  }
}

declare const __DSH_IOS__: boolean | undefined
export const IOS_APP = typeof __DSH_IOS__ !== 'undefined' && __DSH_IOS__

declare const __DSH_RELAY__: string | undefined

/**
 * Relay base for the Wisp v1 TCP-over-WebSocket proxy (`/_relay/wisp/`), served same-origin at
 * `/_relay` by `src/edge/worker.js` on Cloudflare Workers and `scripts/serve.mjs` locally.
 * Fixed at build time: `DSH_RELAY=<path-or-url> npm run build` (empty disables Wisp routing).
 */
export const RELAY: string = typeof __DSH_RELAY__ === 'string' ? __DSH_RELAY__ : '/_relay'

/**
 * Base URL for large on-demand R2 artifacts (Python packages and WASM bundles).
 * Set `DSH_DISTROS_BASE=/_pkg` in production (same-origin CloudFront `/_pkg/*` → R2
 * custom domain with Range slicing and 0 Worker invocations) or a full CDN URL;
 * empty defaults to same-origin `../` relative to `dsh-host`.
 */
export function resolveDistrosUrl(relPath: string, workerLocationHref: string, distrosBase = ''): string {
  const cleanRel = relPath.replace(/^\/+/, '')
  const trimmedBase = distrosBase.replace(/\/+$/, '')
  if (trimmedBase !== '') {
    const absBase = trimmedBase.startsWith('/')
      ? `${new URL(workerLocationHref).origin}${trimmedBase}/`
      : `${trimmedBase}/`
    return new URL(cleanRel, absBase).href
  }
  return new URL(`../${cleanRel}`, workerLocationHref).href
}

/** Resolve `RELAY` against the current origin (supports same-origin `/_relay` or absolute URLs). */
export function resolveRelayBase(origin: string): string {
  const trimmed = RELAY.replace(/\/+$/, '')
  if (trimmed === '') return ''
  return trimmed.startsWith('/') ? `${origin.replace(/\/+$/, '')}${trimmed}` : trimmed
}

/** Resolve the `ws:` / `wss:` Wisp v1 WebSocket endpoint URL, or `''` when relay is disabled. */
export function resolveWispUrl(origin: string): string {
  const relayBase = resolveRelayBase(origin)
  if (relayBase === '') return ''
  const wispUrl = new URL(`${relayBase}/wisp/`)
  wispUrl.protocol = wispUrl.protocol === 'https:' ? 'wss:' : 'ws:'
  return wispUrl.href
}

/**
 * Validate and normalize a user-configured Wisp endpoint URL (`ws://` / `wss://`, or `http://` / `https://`
 * upgraded to `ws:` / `wss:`), ensuring the trailing `/` required by Wisp v1 servers.
 * Returns `null` when `raw` is empty/null (meaning use the built-in default).
 */
export function normalizeCustomWispUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? ''
  if (trimmed === '') return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid Wisp proxy URL: "${trimmed}"`)
  }
  if (parsed.protocol === 'https:') parsed.protocol = 'wss:'
  else if (parsed.protocol === 'http:') parsed.protocol = 'ws:'
  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
    throw new Error(`Unsupported Wisp proxy protocol "${parsed.protocol}" (expected wss:// or ws://)`)
  }
  parsed.hash = ''
  if (!parsed.pathname.endsWith('/')) parsed.pathname = `${parsed.pathname}/`
  return parsed.href
}

/** Default loopback port for the pasted-callback sign-in flow (unused by anything real). */
export const DEFAULT_LOOPBACK_CALLBACK_ORIGIN = 'http://127.0.0.1:41917'

/** BroadcastChannel name the local dev server's `/oauth/callback` page posts the callback URL on. */
export const OAUTH_CALLBACK_CHANNEL = 'dsh-browser-oauth-callback'

/** Whether an origin is loopback HTTP that DeepSeek accepts as an OAuth redirect origin. */
export function isLoopbackHttpOrigin(origin: string): boolean {
  return /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):[0-9]+$/i.test(origin)
}

export const BACKUP_ENTRY = 'dsh-backup-v1.enc'
