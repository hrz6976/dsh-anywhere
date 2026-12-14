/**
 * Page half of the DeepSeek Account bridge (Worker half: `src/worker/account-bridge.ts`).
 *
 * Decides the relay and callback origin before boot, and replays the browser's final
 * `http://127.0.0.1:<port>/oauth/callback?code=…&state=…` into the Worker's web server through the
 * control channel. That URL arrives in one of two ways:
 * - automatically, when the app is served from loopback by `scripts/serve.mjs`, whose
 *   `/oauth/callback` page posts it on a BroadcastChannel; or
 * - pasted by the user into the Browser panel, when the app runs anywhere else
 *   (GitHub Pages, an iPhone Home Screen app) and the redirect lands on a dead loopback port.
 */
import {
  type BrowserHostConfig,
  DEFAULT_LOOPBACK_CALLBACK_ORIGIN,
  IOS_APP,
  isLoopbackHttpOrigin,
  OAUTH_CALLBACK_CHANNEL,
} from '../shared/protocol.ts'

/** Host config derived from where the page is served. */
export function resolveHostConfig(): BrowserHostConfig {
  // Safari and the native app do not share a BroadcastChannel. Use the existing paste flow.
  return { loopbackCallbackOrigin: !IOS_APP && isLoopbackHttpOrigin(location.origin) ? null : DEFAULT_LOOPBACK_CALLBACK_ORIGIN }
}

const isIOS = (): boolean =>
  /iPad|iPhone|iPod/i.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

/**
 * Upstream `BrowserLogin` preopens `window.open('about:blank', '_blank')` synchronously on click
 * and navigates it after `startSignIn` resolves. On iOS Safari / standalone PWAs that blank tab
 * steals focus (suspending the opener) and cannot be navigated across views, leaving the user
 * stuck on `about:blank`. Suppress the blank preopen on iOS so the sign-in modal stays in the
 * foreground and offers a direct link once `authorizeUrl` arrives.
 */
export function suppressIosBlankPopup(): void {
  if (!isIOS()) return
  const nativeOpen = window.open.bind(window)
  window.open = function patchedOpen(url?: string | URL, target?: string, features?: string): Window | null {
    if (url === 'about:blank' || (url instanceof URL && url.href === 'about:blank')) return null
    return nativeOpen(url, target, features)
  }
}

export interface CallbackDelivery {
  call<T>(op: 'oauthCallback', payload: { href: string }): Promise<T>
}

/** Validate a pasted/received OAuth callback URL (auto-prepending `http://` when iOS omits it). */
export function parseCallbackUrl(value: string): URL {
  const trimmed = value.trim().replace(/^[<"'`]+|[>"'`]+$/g, '')
  const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : trimmed.startsWith('//')
      ? `http:${trimmed}`
      : trimmed.startsWith('/oauth/callback')
        ? `${DEFAULT_LOOPBACK_CALLBACK_ORIGIN}${trimmed}`
        : `http://${trimmed}`
  let url: URL
  try { url = new URL(normalized) } catch { throw new Error('That is not a URL. Copy the whole address from the sign-in tab.') }
  if (!isLoopbackHttpOrigin(url.origin) || url.pathname !== '/oauth/callback') {
    throw new Error('Expected an address like http://127.0.0.1:…/oauth/callback?code=…')
  }
  if (!url.searchParams.has('code') || !url.searchParams.has('state')) {
    throw new Error('The address is missing its code/state. Finish approving in the sign-in tab first.')
  }
  return url
}

/** Replay the callback into the Worker's web server with the loopback Host it was issued for. */
export async function deliverCallback(ctrl: CallbackDelivery, value: string): Promise<void> {
  const url = parseCallbackUrl(value)
  const response = await ctrl.call<{ status: number }>('oauthCallback', { href: url.href })
  // 302/204 → signed in; 200 → upstream failure page; 400/410/404 → stale or mismatched.
  if (response.status === 200) throw new Error('Sign-in failed at the code exchange. Start sign-in again.')
  if (response.status === 400) throw new Error('Sign-in rejected this address (state mismatch). Start sign-in again.')
  if (response.status === 410) throw new Error('This sign-in attempt already finished or expired. Start sign-in again.')
  if (response.status === 404) throw new Error('No sign-in is waiting for this address. Start sign-in again.')
}

/** Forward callbacks the local dev server's `/oauth/callback` page broadcasts. */
export function listenForBroadcastCallbacks(ctrl: CallbackDelivery): void {
  if (typeof BroadcastChannel !== 'function') return
  const channel = new BroadcastChannel(OAUTH_CALLBACK_CHANNEL)
  channel.addEventListener('message', (event: MessageEvent<{ href?: unknown }>) => {
    const href = event.data?.href
    if (typeof href !== 'string') return
    deliverCallback(ctrl, href).then(
      () => { channel.postMessage({ ack: href, ok: true }) },
      (error: unknown) => {
        channel.postMessage({ ack: href, ok: false, error: error instanceof Error ? error.message : String(error) })
      },
    )
  })
}
