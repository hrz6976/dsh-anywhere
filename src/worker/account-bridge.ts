/**
 * Makes upstream DeepSeek Account sign-in (`@deepseek-ai/dsh-deepseek-account`) usable from a
 * static, browser-only host.
 *
 * DeepSeek accepts only a loopback HTTP `redirect_uri` origin, and the account service rejects any
 * other `callbackOrigin`. When the page is not served from loopback HTTP, the `account/startSignIn`
 * RPC is rewritten to a fixed loopback origin. The page then hands back the browser's final
 * `…/oauth/callback?code=…` URL (pasted by the user, or broadcast by the local dev server) and
 * {@link deliverOAuthCallback} replays it. (Non-CORS requests to `platform.deepseek.com` and
 * `harness.deepseek.com` are tunneled end-to-end over Wisp by `wisp-fetch.ts`.)
 */
import { runAtAsyncContextRoot } from '#dsh-runtime/node/builtin_modules/implemented/async_hooks.ts'
import {
  createSyntheticExchange, type RequestListener, type ResponseSink,
} from '#dsh-runtime/transport/synthetic-http.ts'
import {
  type BrowserHostConfig,
  type ControlEvent,
  isLoopbackHttpOrigin,
} from '../shared/protocol.ts'

const START_SIGN_IN_PATH = /\/api\/account\/startSignIn$/

let config: BrowserHostConfig = { loopbackCallbackOrigin: null }
let notify: (event: ControlEvent) => void = () => {}

export function configureAccountBridge(next: BrowserHostConfig, emit: (event: ControlEvent) => void): void {
  config = next
  notify = emit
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
