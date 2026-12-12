import type { NetworkBackendKind } from '../../shared/protocol.ts'
import type { TailscaleStatus } from '../tailscale/protocol.ts'
import { isLoopbackHost, isTailnetHost } from './address.ts'
import { ipv4InCidr } from '../easytier/protocol.ts'
import { PROXY_ORIGINS } from './http-routes.ts'

/** True for loopback, RFC1918, link-local, CGNAT, and IPv6 local addresses that must stay on the client. */
export function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0.0.0.0' || host === '::') {
    return true
  }
  if (/^fe[89ab][0-9a-f]:/.test(host) || /^f[cd][0-9a-f]{2}:/.test(host)) {
    return true
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4 === null) return false
  const a = Number(ipv4[1])
  const b = Number(ipv4[2])
  if (a === 127 || a === 10 || a === 0) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

interface Routes {
  nativeFetch: typeof fetch
  wispFetch: typeof fetch
  pageOrigin: string
  getClient(): { fetch: typeof fetch } | null
  getStatus(): TailscaleStatus | null
  getBackend(): NetworkBackendKind
  easyTierCidr?(): string | null
  ready?(signal?: AbortSignal | null): Promise<void>
}

export function createHttpRouter(deps: Routes) {
  const learned = new Set<string>()
  const route: typeof fetch = async (input, init) => {
    const request = typeof input === 'object' && 'url' in input ? input : null
    const url = new URL(request?.url ?? String(input), deps.pageOrigin)
    const direct = deps.nativeFetch
    if (url.origin === deps.pageOrigin || !/^https?:$/.test(url.protocol) || isLoopbackHost(url.hostname)) {
      return direct(input, init)
    }
    const signal = init?.signal ?? request?.signal
    signal?.throwIfAborted()
    await deps.ready?.(signal)
    signal?.throwIfAborted()
    const status = deps.getStatus()
    const ts = deps.getClient()
    const privateHost = isTailnetHost(url.hostname, status?.netMap ?? null)
    const cidr = deps.easyTierCidr?.()
    if (cidr && ipv4InCidr(url.hostname, cidr)) {
      if (privateHost) throw new TypeError('Ambiguous private network')
      throw new TypeError('EasyTier HTTP is unavailable')
    }
    if (!privateHost && isLocalOrPrivateHost(url.hostname)) return direct(input, init)

    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase()
    const safe = (method === 'GET' || method === 'HEAD') && !(init?.body ?? request?.body)
    const redirect = init?.redirect ?? request?.redirect ?? 'follow'
    const options: RequestInit = { ...init, redirect: 'manual' }

    const proxy = () => {
      signal?.throwIfAborted()
      const backend = privateHost ? 'tailscale' : deps.getBackend()
      if (backend === 'wisp') return deps.wispFetch(input, options)
      if (backend === 'easytier') throw new TypeError('EasyTier HTTP is unavailable')
      if (!ts || status?.ipnState !== 'Running') throw new TypeError('Tailscale is not connected')
      if (!privateHost && !status.config.exitNodeId) throw new TypeError('Select a Tailscale exit node')
      return ts.fetch(input, options)
    }

    let response: Response
    if (privateHost || PROXY_ORIGINS.has(url.origin) || learned.has(url.origin)) {
      response = await proxy()
    } else {
      let native: Response | undefined
      try {
        native = await direct(input, options)
      } catch (err) {
        if (!safe || signal?.aborted || !(err instanceof TypeError)) throw err
      }
      if (native?.type === 'opaqueredirect') {
        if (!safe || redirect === 'error') throw new TypeError('Cannot inspect redirect without replaying the request')
        response = await proxy()
      } else if (native) {
        response = native
      } else {
        response = await proxy()
        if (response.ok && !signal?.aborted) learned.add(url.origin)
      }
    }
    if (redirect === 'manual' || ![301, 302, 303, 307, 308].includes(response.status)) return response
    const location = response.headers.get('location')
    if (!location && redirect === 'follow') return response
    await response.body?.cancel()
    if (!safe || redirect === 'error' || !location) throw new TypeError('Unexpected HTTP redirect')
    const next = new URL(location, url)
    if (next.origin !== url.origin) throw new TypeError('Cross-origin redirect requires explicit approval')
    const result = await route(next, { ...options, method, signal, headers: init?.headers ?? request?.headers })
    if ([301, 302, 303, 307, 308].includes(result.status)) {
      await result.body?.cancel()
      throw new TypeError('Too many redirects')
    }
    const followed = new Response(result.body, result)
    Object.defineProperties(followed, {
      redirected: { value: true },
      url: { value: result.url || next.href },
    })
    return followed
  }
  return { fetch: route, learned }
}
