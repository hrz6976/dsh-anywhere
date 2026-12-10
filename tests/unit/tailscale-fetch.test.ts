import { describe, expect, it, vi } from 'vitest'
import { createTailscaleSmartFetch } from '../../src/worker/tailscale-fetch.ts'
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

describe('createTailscaleSmartFetch', () => {
  it('routes tailnet hosts through Tailscale, loopback native, and public hosts to the Wisp egress', async () => {
    const nativeFetch = vi.fn(async (input: RequestInfo | URL) => new Response(`native:${String(input)}`, { status: 200 }))
    const wispFetch = vi.fn(async (input: RequestInfo | URL) => new Response(`wisp:${String(input)}`, { status: 200 }))
    const tsFetch = vi.fn(async (input: RequestInfo | URL) => new Response(`ts:${String(input)}`, { status: 200 }))
    const status = runningStatus()

    const smart = createTailscaleSmartFetch({
      nativeFetch: nativeFetch as unknown as typeof fetch,
      nextFetch: wispFetch as unknown as typeof fetch,
      pageOrigin: 'https://dsh-anywhere.dpsk.dev',
      getClient: () => ({ fetch: tsFetch }) as unknown as TailscaleWorkerClient,
      getStatus: () => status,
      getBackend: () => 'wisp',
    })

    expect(await (await smart.fetch('http://127.0.0.1:8080/health')).text()).toBe('native:http://127.0.0.1:8080/health')
    expect(await (await smart.fetch('https://api.deepseek.com/v1/models')).text()).toBe('wisp:https://api.deepseek.com/v1/models')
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
    const smart = createTailscaleSmartFetch({
      nativeFetch: nativeFetch as unknown as typeof fetch,
      nextFetch: wispFetch as unknown as typeof fetch,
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
    expect(smart.originModes.get('https://nocors.example')).toBe('tailscale')
    expect(tsFetch).toHaveBeenCalledTimes(1)

    // Subsequent call to cached origin skips nativeFetch.
    nativeFetch.mockClear()
    const res2 = await smart.fetch('https://nocors.example/next')
    expect(await res2.text()).toBe('via-exit')
    expect(nativeFetch).not.toHaveBeenCalled()
    expect(tsFetch).toHaveBeenCalledTimes(2)
  })

  it('throws an actionable error when reaching a tailnet host while disconnected', async () => {
    const smart = createTailscaleSmartFetch({
      nativeFetch: vi.fn() as unknown as typeof fetch,
      nextFetch: vi.fn() as unknown as typeof fetch,
      pageOrigin: 'https://dsh-anywhere.dpsk.dev',
      getClient: () => null,
      getStatus: () => null,
      getBackend: () => 'wisp',
    })

    await expect(smart.fetch('http://devbox.tail.ts.net/')).rejects.toThrow(/Tailscale is not connected/i)
  })
})
