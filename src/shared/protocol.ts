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
}

/** Page-decided settings the Worker needs before boot. */
export interface BrowserHostConfig {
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

/** Unsolicited Worker → page notifications on the control port. */
export type ControlEvent =
  | { readonly event: 'boot'; readonly phase: 'storage' | 'download' | 'unpack' | 'restore' | 'host'; readonly bytes?: number }
  | { readonly event: 'boot-error'; readonly message: string }
  | { readonly event: 'account-sign-in-started'; readonly callbackOrigin: string; readonly rewritten: boolean }

export interface StorageStatus {
  readonly backend: 'opfs'
  readonly usage: { files: number; directories: number; bytes: number } | null
}

export interface WorkspaceFile {
  readonly path: string
  readonly bytes: Uint8Array
}

export interface DistroManifest {
  readonly core: string
  readonly pythonExtra: string
  readonly ffmpeg?: {
    readonly coreJs: string
    readonly wasm: string
  }
  readonly libreoffice?: {
    readonly base: string
  }
}

/** Origins whose account endpoints lack CORS and must go through the relay. */
export const RELAYED_ACCOUNT_ORIGINS: Readonly<Record<string, string>> = {
  'https://platform.deepseek.com': 'platform',
  'https://harness.deepseek.com': 'harness',
}

declare const __DSH_RELAY__: string | undefined
declare const __DSH_DISTROS_BASE__: string | undefined

/**
 * Relay base for DeepSeek account API, package mirrors, Wisp proxy, and CORS fetch (served
 * same-origin at `/_relay` by `src/edge/worker.js` on Cloudflare Workers and `scripts/serve.mjs` locally).
 * Fixed at build time: `DSH_RELAY=<path-or-url> npm run build` (empty disables all relay routes).
 */
export const RELAY: string = typeof __DSH_RELAY__ === 'string' ? __DSH_RELAY__ : '/_relay'

/**
 * Base URL for large on-demand R2 artifacts (`python-extra.<hash>.erofs`, heavy WASM bundles).
 * Set `DSH_DISTROS_BASE=https://distros.dsh.1919114.xyz/distros` when an R2 Custom Domain is
 * configured (0 Worker invocations + native Cloudflare Edge Range Slicing); empty defaults to
 * same-origin `../distros/` relative to `dsh-host`.
 */
export const DISTROS_BASE: string = typeof __DSH_DISTROS_BASE__ === 'string' ? __DSH_DISTROS_BASE__ : ''

export function resolveDistrosUrl(relPath: string, workerLocationHref: string): string {
  const cleanRel = relPath.replace(/^\/+/, '')
  const trimmedBase = DISTROS_BASE.replace(/\/+$/, '')
  if (trimmedBase !== '') {
    const absBase = trimmedBase.startsWith('/')
      ? `${new URL(workerLocationHref).origin}${trimmedBase}/`
      : `${trimmedBase}/`
    return new URL(cleanRel, absBase).href
  }
  return new URL(`../distros/${cleanRel}`, workerLocationHref).href
}

/** Resolve `RELAY` against the current origin (supports same-origin `/_relay` or absolute URLs). */
export function resolveRelayBase(origin: string): string {
  const trimmed = RELAY.replace(/\/+$/, '')
  if (trimmed === '') return ''
  return trimmed.startsWith('/') ? `${origin.replace(/\/+$/, '')}${trimmed}` : trimmed
}

/** Rewrite cross-origin HTTP(S) URLs through `/_relay/fetch` when a relay is configured. */
export function relayFetchUrl(url: string, followRedirects = true): { target: string; relayed: boolean } {
  const origin = typeof self !== 'undefined' && typeof self.location?.origin === 'string' ? self.location.origin : ''
  const relayBase = origin === '' ? '' : resolveRelayBase(origin)
  let parsed: URL
  try { parsed = new URL(url, origin || undefined) } catch { return { target: url, relayed: false } }
  const relayed = relayBase !== '' && (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== origin
  const target = relayed
    ? `${relayBase}/fetch?url=${encodeURIComponent(parsed.href)}${followRedirects ? '' : '&redirect=manual'}`
    : url
  return { target, relayed }
}

/** Default loopback port for the pasted-callback sign-in flow (unused by anything real). */
export const DEFAULT_LOOPBACK_CALLBACK_ORIGIN = 'http://127.0.0.1:41917'

/** BroadcastChannel name the local dev server's `/oauth/callback` page posts the callback URL on. */
export const OAUTH_CALLBACK_CHANNEL = 'dsh-browser-oauth-callback'

/** Whether an origin is loopback HTTP that DeepSeek accepts as an OAuth redirect origin. */
export function isLoopbackHttpOrigin(origin: string): boolean {
  return /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):[0-9]+$/i.test(origin)
}
