import { describe, expect, it, vi } from 'vitest'
import { createHttpRouter } from '../../src/worker/net/http-router.ts'
import { isLoopbackHost, isTailnetHost, isTailscaleIp } from '../../src/worker/net/address.ts'
import type { TailscaleWorkerClient } from '../../src/worker/tailscale/client.ts'
import type { NetworkBackendKind } from '../../src/shared/protocol.ts'
import type { TailscaleStatus } from '../../src/worker/tailscale/protocol.ts'

function runningStatus(overrides?: Partial<TailscaleStatus['config']>): TailscaleStatus {
  return {
    phase: 'running',
    ipnState: 'Running',
    authUrl: null,
    error: null,
    config: { ...overrides },
    netMap: {
      self: {
        id: 'self-1',
        name: 'dsh-browser.tail.ts.net.',
        hostName: 'dsh-browser',
        addresses: ['100.64.0.1'],
        machineKey: 'mkey:self',
        nodeKey: 'nodekey:self',
        machineStatus: 'Authorized',
      },
      peers: [
        {
          id: 'peer-1',
          name: 'devbox.tail.ts.net.',
          hostName: 'devbox',
          os: 'linux',
          addresses: ['100.64.0.42'],
          machineKey: 'mkey:p1',
          nodeKey: 'nodekey:p1',
          online: true,
          tailscaleSSHEnabled: true,
          exitNodeOption: true,
          exitNodeActive: Boolean(overrides?.exitNodeId),
        },
      ],
      lockedOut: false,
    },
  }
}

describe('tailscale-fetch host classification', () => {
  it('distinguishes loopback from Tailscale IPv4 CGNAT and IPv6 ULA ranges', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('[::1]')).toBe(true)
    expect(isLoopbackHost('100.64.0.42')).toBe(false)

    expect(isTailscaleIp('100.64.0.1')).toBe(true)
    expect(isTailscaleIp('100.127.255.254')).toBe(true)
    expect(isTailscaleIp('100.63.0.1')).toBe(false)
    expect(isTailscaleIp('100.128.0.1')).toBe(false)
    expect(isTailscaleIp('[fd7a:115c:a1e0::1]')).toBe(true)
    expect(isTailscaleIp('192.168.1.1')).toBe(false)
  })

  it('identifies .ts.net, Tailscale IPs, and MagicDNS peer names', () => {
    const netMap = runningStatus().netMap
    expect(isTailnetHost('mybox.tail1234.ts.net', null)).toBe(true)
    expect(isTailnetHost('100.100.100.100', null)).toBe(true)
    expect(isTailnetHost('devbox', netMap)).toBe(true)
    expect(isTailnetHost('devbox.tail.ts.net', netMap)).toBe(true)
    expect(isTailnetHost('api.deepseek.com', netMap)).toBe(false)
  })
})

describe('createHttpRouter', () => {
  it('routes tailnet hosts through Tailscale, loopback native, and public hosts directly first', async () => {
    const nativeFetch = vi.fn(async (input: RequestInfo | URL) => new Response(`native:${String(input)}`, { status: 200 }))
    const wispFetch = vi.fn(async (input: RequestInfo | URL) => new Response(`wisp:${String(input)}`, { status: 200 }))
    const tsFetch = vi.fn(async (input: RequestInfo | URL) => new Response(`ts:${String(input)}`, { status: 200 }))
    const status = runningStatus()

    const smart = createHttpRouter({
      nativeFetch: nativeFetch as unknown as typeof fetch,
      wispFetch: wispFetch as unknown as typeof fetch,
      pageOrigin: 'https://dsh-anywhere.dpsk.dev',
      getClient: () => ({ fetch: tsFetch }) as unknown as TailscaleWorkerClient,
      getStatus: () => status,
      getBackend: () => 'wisp',
    })

    expect(await (await smart.fetch('http://127.0.0.1:8080/health')).text()).toBe('native:http://127.0.0.1:8080/health')
    expect(await (await smart.fetch('https://api.deepseek.com/v1/models')).text()).toBe('native:https://api.deepseek.com/v1/models')
    expect(await (await smart.fetch('http://devbox:3080/api/ping')).text()).toBe('ts:http://devbox:3080/api/ping')
    expect(await (await smart.fetch('http://100.64.0.42:8080/')).text()).toBe('ts:http://100.64.0.42:8080/')
    expect(await (await smart.fetch('https://[fd7a:115c:a1e0::42]/status')).text()).toBe('ts:https://[fd7a:115c:a1e0::42]/status')
    expect(tsFetch).toHaveBeenCalledTimes(3)
  })

  it('follows the Settings-selected backend for public fetches', async () => {
    const nativeFetch = vi.fn(async () => { throw new TypeError('Failed to fetch') })
    const wispFetch = vi.fn(async () => new Response('via-wisp', { status: 200 }))
    const tsFetch = vi.fn(async () => new Response('via-exit', { status: 200 }))

    // Wisp backend keeps public traffic on Wisp even when an Exit Node is configured.
    let backend: NetworkBackendKind = 'wisp'
    const status = runningStatus({ exitNodeId: 'peer-1', routeAll: true })
    const smart = createHttpRouter({
      nativeFetch: nativeFetch as unknown as typeof fetch,
      wispFetch: wispFetch as unknown as typeof fetch,
      pageOrigin: 'https://dsh-anywhere.dpsk.dev',
      getClient: () => ({ fetch: tsFetch }) as unknown as TailscaleWorkerClient,
      getStatus: () => status,
      getBackend: () => backend,
    })

    expect(await (await smart.fetch('https://nocors.example/data')).text()).toBe('via-wisp')
    expect(tsFetch).not.toHaveBeenCalled()

    // Selecting Tailscale as the public egress sends CORS-failed traffic through the Exit Node.
    backend = 'tailscale'
    const res1 = await smart.fetch('https://nocors.example/data', { method: 'POST', body: 'payload' })
    expect(await res1.text()).toBe('via-exit')
    expect(smart.learned.has('https://nocors.example')).toBe(true)
    expect(tsFetch).toHaveBeenCalledTimes(1)

    // Subsequent call to cached origin skips nativeFetch.
    nativeFetch.mockClear()
    const res2 = await smart.fetch('https://nocors.example/next')
    expect(await res2.text()).toBe('via-exit')
    expect(nativeFetch).not.toHaveBeenCalled()
    expect(tsFetch).toHaveBeenCalledTimes(2)
  })

  it('throws an actionable error when reaching a tailnet host while disconnected', async () => {
    const smart = createHttpRouter({
      nativeFetch: vi.fn() as unknown as typeof fetch,
      wispFetch: vi.fn() as unknown as typeof fetch,
      pageOrigin: 'https://dsh-anywhere.dpsk.dev',
      getClient: () => null,
      getStatus: () => null,
      getBackend: () => 'wisp',
    })

    await expect(smart.fetch('http://devbox.tail.ts.net/')).rejects.toThrow(/Tailscale is not connected/i)
  })
})

it('never replays unsafe methods or switches to an unselected egress', async () => {
  const nativeFetch = vi.fn(async () => { throw new TypeError('delivery unknown') })
  const wispFetch = vi.fn(async () => new Response('relay'))
  let backend: NetworkBackendKind = 'wisp'
  const router = createHttpRouter({ nativeFetch, wispFetch, pageOrigin: 'https://test.local', getClient: () => null,
    getStatus: () => null, getBackend: () => backend })
  await expect(router.fetch(new Request('https://test.example/', { method: 'POST', body: 'one' }))).rejects.toThrow('delivery unknown')
  expect(router.learned.size).toBe(0)
  for (backend of ['tailscale', 'easytier'] as const) {
    for (const host of ['platform', 'api-internal', 'harness']) {
      for (const method of ['GET', 'POST']) await expect(router.fetch('https://' + host + '.deepseek.com', { method })).rejects.toThrow()
    }
  }
  expect(nativeFetch).toHaveBeenCalledTimes(1)
  expect(wispFetch).not.toHaveBeenCalled()
})

it('does not learn from aborts, redirects, or failed relays', async () => {
  const opaque = Object.defineProperty(new Response(), 'type', { value: 'opaqueredirect' })
  const nativeFetch = vi.fn(async () => opaque)
  const wispFetch = vi.fn(async () => new Response('redirect'))
  const router = createHttpRouter({ nativeFetch, wispFetch, pageOrigin: 'https://test.local', getClient: () => null,
    getStatus: () => null, getBackend: () => 'wisp' })
  const url = 'https://test.example'
  await router.fetch(url, { redirect: 'manual' })
  await expect(router.fetch(url, { method: 'POST' })).rejects.toThrow()
  await expect(router.fetch(url, { signal: AbortSignal.abort() })).rejects.toThrow()
  nativeFetch.mockRejectedValueOnce(new TypeError('no cors'))
  wispFetch.mockRejectedValueOnce(new TypeError('no relay'))
  await expect(router.fetch(url)).rejects.toThrow('no relay')
  expect(wispFetch).toHaveBeenCalledTimes(2)
  expect(router.learned.size).toBe(0)
})

it('never probes a known EasyTier subnet over the LAN or another mesh', async () => {
  const nativeFetch = vi.fn()
  const router = createHttpRouter({ pageOrigin: 'https://test.local', nativeFetch, wispFetch: nativeFetch,
    getClient: () => null, getStatus: () => null, getBackend: () => 'wisp', easyTierCidr: () => '10.20.30.5/24' })
  await expect(router.fetch('https://10.20.30.9')).rejects.toThrow(/EasyTier/)
  expect(nativeFetch).not.toHaveBeenCalled()
})
