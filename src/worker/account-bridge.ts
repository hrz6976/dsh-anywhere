/**
 * Makes upstream DeepSeek Account sign-in (`@deepseek-ai/dsh-deepseek-account`) usable from a
 * static, browser-only host. Two upstream assumptions don't hold in a browser:
 *
 * 1. **CORS.** `platform.deepseek.com/auth-api/**` and `harness.deepseek.com/api/**` send no
 *    `Access-Control-Allow-Origin` (their OPTIONS preflight answers 405). A page can only reach
 *    them through a relay. This module rewrites those requests to `<RELAY>/<platform|harness>/…`
 *    (the build-time relay, see `shared/protocol.ts`). Inference on `api.deepseek.com` already allows CORS and is
 *    never relayed.
 * 2. **Loopback callback.** DeepSeek accepts only a loopback HTTP `redirect_uri` origin, and the
 *    account service rejects any other `callbackOrigin`. When the page is not served from
 *    loopback HTTP, the `account/startSignIn` RPC is rewritten to a fixed loopback origin. The
 *    page then hands back the browser's final `…/oauth/callback?code=…` URL (pasted by the user,
 *    or broadcast by the local dev server) and {@link deliverOAuthCallback} replays it.
 */
import { runAtAsyncContextRoot } from '#dsh-runtime/node/builtin_modules/implemented/async_hooks.ts'
import {
  createSyntheticExchange, type RequestListener, type ResponseSink,
} from '#dsh-runtime/transport/synthetic-http.ts'
import {
  type BrowserHostConfig,
  type ControlEvent,
  isLoopbackHttpOrigin,
  RELAYED_ACCOUNT_ORIGINS,
  relayFetchUrl,
  resolveRelayBase,
} from '../shared/protocol.ts'
import { shouldProxyOrigin } from './cors-proxy.ts'

const START_SIGN_IN_PATH = /\/api\/account\/startSignIn$/

let config: BrowserHostConfig = { loopbackCallbackOrigin: null }
let notify: (event: ControlEvent) => void = () => {}

export function configureAccountBridge(next: BrowserHostConfig, emit: (event: ControlEvent) => void): void {
  config = next
  notify = emit
}

/** Route non-CORS DeepSeek account origins (and opt-in proxied LLM provider origins) through the configured relay. */
export function installAccountRelayFetch(): void {
  const nativeFetch = globalThis.fetch.bind(globalThis)
  const relay = resolveRelayBase(self.location.origin)
  globalThis.fetch = function relayFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (relay === '') return nativeFetch(input, init)
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    let url: URL
    try { url = new URL(href) } catch { return nativeFetch(input, init) }
    const key = RELAYED_ACCOUNT_ORIGINS[url.origin]
    if (key !== undefined) {
      const target = `${relay}/${key}${url.pathname}${url.search}`
      if (input instanceof Request) return nativeFetch(new Request(target, input), init)
      return nativeFetch(target, init)
    }
    if (shouldProxyOrigin(url.origin)) {
      const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : undefined)
      const followRedirects = redirect !== 'manual' && redirect !== 'error'
      const { target, relayed } = relayFetchUrl(url.href, followRedirects)
      if (relayed) {
        if (input instanceof Request) return nativeFetch(new Request(target, input), init)
        return nativeFetch(target, init)
      }
    }
    return nativeFetch(input, init)
  }
}

interface TunnelRequestFrame {
  t: 'req'
  url: string
  method: string
  body?: ArrayBuffer | Blob | ReadableStream<Uint8Array>
}

function isStartSignInFrame(data: unknown): data is TunnelRequestFrame {
  if (data === null || typeof data !== 'object') return false
  const frame = data as Partial<TunnelRequestFrame>
  if (frame.t !== 'req' || frame.method !== 'POST' || typeof frame.url !== 'string') return false
  try { return START_SIGN_IN_PATH.test(new URL(frame.url).pathname) } catch { return false }
}

/**
 * Inspect one page → Worker tunnel frame and, for `account/startSignIn`, swap the non-loopback
 * page origin for the configured loopback callback origin. Every other frame passes untouched.
 */
export function rewriteTunnelFrame(data: unknown): unknown {
  if (!isStartSignInFrame(data) || !(data.body instanceof ArrayBuffer)) return data
  let message: { payload?: unknown }
  try { message = JSON.parse(new TextDecoder().decode(data.body)) as { payload?: unknown } } catch { return data }
  // Typert sends named arguments: `{ args: { client, callbackOrigin, loginSource } }`.
  const args = (message.payload as { args?: { callbackOrigin?: unknown } } | undefined)?.args
  if (args === undefined || typeof args.callbackOrigin !== 'string') return data
  const pageOrigin = args.callbackOrigin
  const loopback = config.loopbackCallbackOrigin
  const rewritten = loopback !== null && pageOrigin !== loopback
  if (rewritten) args.callbackOrigin = loopback
  notify({ event: 'account-sign-in-started', callbackOrigin: rewritten ? loopback : pageOrigin, rewritten })
  if (!rewritten) return data
  return { ...data, body: new TextEncoder().encode(JSON.stringify(message)).buffer }
}

/**
 * Replay a browser's OAuth callback URL into the web server's request listener with its original
 * loopback `Host`. (The page tunnel can't do this: it pins `host` to its synthetic origin, and the
 * account plugin only answers requests addressed to the callback origin.)
 * @returns the HTTP status the account plugin answered with.
 */
export async function deliverOAuthCallback(href: string, listener: RequestListener): Promise<number> {
  const url = new URL(href)
  if (!isLoopbackHttpOrigin(url.origin) || url.pathname !== '/oauth/callback') {
    throw new Error('dsh-browser: not a loopback /oauth/callback URL')
  }
  return await new Promise<number>((resolve, reject) => {
    const sink: ResponseSink = {
      head: (status) => { resolve(status) },
      chunk: () => {},
      end: (payload) => { resolve(payload?.status ?? 200) },
      fail: (message) => { reject(new Error(message)) },
    }
    const exchange = createSyntheticExchange({
      t: 'req', id: -1, method: 'GET', url: `${url.pathname}${url.search}`, headers: { host: url.host },
    } as Parameters<typeof createSyntheticExchange>[0], sink)
    runAtAsyncContextRoot(() => { listener(exchange.req, exchange.res) })
  })
}
