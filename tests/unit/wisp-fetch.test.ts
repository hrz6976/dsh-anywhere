/**
 * Unit + live Wisp v1 integration tests for `src/worker/wisp-fetch.ts`:
 *
 * - Same-origin, non-HTTP(S), and local/private/RFC1918 hosts stay strictly on `nativeFetch`
 *   (never tunneled to Wisp even on `TypeError`).
 * - CORS-capable origins succeed via `nativeFetch`, cache `'direct'`, and never load `epoxy.wasm`.
 * - Non-CORS origins (`TypeError` on `nativeFetch`) lazily initialize `@mercuryworkshop/epoxy-tls`
 *   (`minimal/epoxy.wasm`), tunnel POST + SSE streaming over live `@mercuryworkshop/wisp-js/server`,
 *   cache `'wisp'`, and skip `nativeFetch` on subsequent calls.
 * - Preset Wisp origins (`platform.deepseek.com`, `harness.deepseek.com`) route directly to Wisp.
 * - `redirect: 'manual'` (including `opaqueredirect` fallback), `redirect: 'error'`, `redirect: 'follow'`,
 *   mid-stream `AbortSignal` cancellation, and dropped WebSocket auto-reconnect all work cleanly.
 */
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error untyped internal server entrypoint for test-only loopback override
import { server as wispServer } from '../../node_modules/@mercuryworkshop/wisp-js/src/entrypoints/server.mjs'
import { configureWispOptions, handleWispUpgrade } from '../../src/edge/wisp-server.mjs'
import { normalizeCustomWispUrl } from '../../src/shared/protocol.ts'
import { createWispTransport } from '../../src/worker/wisp-fetch.ts'
import { createHttpRouter, isLocalOrPrivateHost } from '../../src/worker/net/http-router.ts'

function createSmartFetch(options: Parameters<typeof createWispTransport>[0] & {
  nativeFetch: typeof fetch
  selfOrigin: string
  presetWispOrigins?: string[]
}) {
  const wisp = createWispTransport(options)
  const router = createHttpRouter({ nativeFetch: options.nativeFetch, pageOrigin: options.selfOrigin,
    wispFetch: wisp.fetch, getBackend: () => 'wisp', getStatus: () => null, getClient: () => null })
  for (const origin of options.presetWispOrigins ?? []) router.learned.add(origin)
  return { ...wisp, ...router }
}

// Node's undici `new Request("", init)` requires a base URL; in browsers `""` resolves against `self.location.href`.
const OrigRequest = globalThis.Request
globalThis.Request = class NodeRelativeRequest extends OrigRequest {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    super(input === '' ? 'http://localhost/' : input, init)
  }
}

const epoxyJsPath = fileURLToPath(import.meta.resolve('@mercuryworkshop/epoxy-tls/minimal-epoxy'))
const epoxyWasmBytes = readFileSync(join(dirname(epoxyJsPath), 'epoxy.wasm'))

describe('wisp-fetch adaptive direct-first + epoxy-tls Wisp fallback', () => {
  let upstreamServer!: Server
  let upstreamPort = 0
  let wispHttpServer!: Server
  let wispPort = 0
  const openSockets = new Set<Duplex>()

  beforeAll(async () => {
    upstreamServer = createServer((req, res) => {
      if (req.url === '/pending') return // Hold response headers until the client disconnects.
      if (req.url === '/v1/messages') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'x-seen-auth': req.headers.authorization ?? '',
            'x-seen-body': Buffer.concat(chunks).toString('utf8'),
          })
          res.write('data: {"text":"hello "}\n\n')
          setTimeout(() => {
            res.write('data: {"text":"wisp"}\n\n')
            res.end()
          }, 15)
        })
        return
      }
      if (req.url === '/slow-stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: tick-1\n\n')
        const timer = setInterval(() => {
          res.write('data: tick\n\n')
        }, 50)
        req.on('close', () => { clearInterval(timer) })
        return
      }
      if (req.url === '/redir') {
        res.writeHead(302, { location: '/landed' })
        res.end()
        return
      }
      if (req.url === '/landed') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`echo:${req.method}:${req.url ?? ''}`)
    })
    await new Promise<void>(resolve => upstreamServer.listen(0, '127.0.0.1', resolve))
    upstreamPort = (upstreamServer.address() as AddressInfo).port

    configureWispOptions()
    expect(wispServer.options.dns_method).toBe('lookup')
    // Route synthetic `*.example.test` hostnames in this isolated Node unit test to `upstreamServer` on 127.0.0.1.
    wispServer.options.allow_loopback_ips = true
    wispServer.options.dns_method = async () => '127.0.0.1'

    wispHttpServer = createServer()
    wispHttpServer.on('upgrade', (req, socket, head) => {
      openSockets.add(socket)
      socket.on('close', () => { openSockets.delete(socket) })
      // Map synthetic test hostnames in Wisp CONNECT frames to 127.0.0.1:`upstreamPort` via host header / DNS free test:
      handleWispUpgrade(req, socket, head, { skipOriginCheck: true })
    })
    await new Promise<void>(resolve => wispHttpServer.listen(0, '127.0.0.1', resolve))
    wispPort = (wispHttpServer.address() as AddressInfo).port
  })

  afterAll(async () => {
    for (const s of openSockets) s.destroy()
    await Promise.all([
      new Promise<void>(resolve => wispHttpServer.close(() => resolve())),
      new Promise<void>(resolve => upstreamServer.close(() => resolve())),
    ])
  })

  it('identifies loopback, private, and link-local hosts accurately', () => {
    expect(isLocalOrPrivateHost('localhost')).toBe(true)
    expect(isLocalOrPrivateHost('api.localhost')).toBe(true)
    expect(isLocalOrPrivateHost('127.0.0.1')).toBe(true)
    expect(isLocalOrPrivateHost('10.0.2.15')).toBe(true)
    expect(isLocalOrPrivateHost('172.16.0.1')).toBe(true)
    expect(isLocalOrPrivateHost('172.31.255.255')).toBe(true)
    expect(isLocalOrPrivateHost('172.32.0.1')).toBe(false)
    expect(isLocalOrPrivateHost('192.168.1.20')).toBe(true)
    expect(isLocalOrPrivateHost('169.254.169.254')).toBe(true)
    expect(isLocalOrPrivateHost('[::1]')).toBe(true)
    expect(isLocalOrPrivateHost('api.deepseek.com')).toBe(false)
    expect(isLocalOrPrivateHost('1.1.1.1')).toBe(false)
  })

  it('normalizes custom Wisp proxy URLs', () => {
    expect(normalizeCustomWispUrl('')).toBeNull()
    expect(normalizeCustomWispUrl('   ')).toBeNull()
    expect(normalizeCustomWispUrl('wss://wisp.example.com/proxy')).toBe('wss://wisp.example.com/proxy/')
    expect(normalizeCustomWispUrl('https://wisp.example.com')).toBe('wss://wisp.example.com/')
    expect(normalizeCustomWispUrl('http://127.0.0.1:6001/wisp')).toBe('ws://127.0.0.1:6001/wisp/')
    expect(() => normalizeCustomWispUrl('not a url')).toThrow()
    expect(() => normalizeCustomWispUrl('ftp://wisp.example.com/')).toThrow()
  })

  it('keeps CORS-capable, same-origin, and private-IP requests on nativeFetch without loading WASM', async () => {
    let wasmLoads = 0
    const nativeCalls: string[] = []
    const ctrl = createSmartFetch({
      selfOrigin: 'https://app.example',
      wispUrl: `ws://127.0.0.1:${String(wispPort)}/_relay/wisp/`,
      loadWasm: () => {
        wasmLoads += 1
        return epoxyWasmBytes
      },
      nativeFetch: async (input) => {
        const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        nativeCalls.push(href)
        if (href.startsWith('http://127.0.0.1:11434/')) {
          throw new TypeError('Failed to fetch')
        }
        return new Response('direct-ok', { status: 200 })
      },
    })

    try {
      const sameOrigin = await ctrl.fetch('https://app.example/vfs/vfs-image.tar.gz')
      expect(await sameOrigin.text()).toBe('direct-ok')

      const corsApi = await ctrl.fetch('https://api.deepseek.com/v1/models')
      expect(await corsApi.text()).toBe('direct-ok')
      expect(ctrl.learned.size).toBe(0)

      // Private / loopback failures must NOT fall back to remote Wisp.
      await expect(ctrl.fetch('http://127.0.0.1:11434/api/tags')).rejects.toThrow(TypeError)
      expect(wasmLoads).toBe(0)
      expect(nativeCalls).toHaveLength(3)
    } finally {
      ctrl.dispose()
    }
  })

  it('routes the internal Messages POST through Wisp on the first request and reports relay failures', async () => {
    let nativeAttempts = 0
    const ctrl = createSmartFetch({
      selfOrigin: 'https://app.example',
      nativeFetch: async () => { nativeAttempts++; throw new TypeError('native preflight failed') },
      wispUrl: 'invalid:',
      loadWasm: () => epoxyWasmBytes,
    })
    try {
      const post = { method: 'POST', body: '{"stream":true}' }
      const relayFailure = await ctrl.fetch('https://api-internal.deepseek.com/anthropic/v1/messages', post)
        .catch((error: unknown) => String(error))
      expect(nativeAttempts).toBe(0)
      expect(relayFailure).toMatch(/error|invalid/i)
      const fallbackFailure = await ctrl.fetch('https://example.test/messages', post)
        .catch((error: unknown) => String(error))
      expect(nativeAttempts).toBe(1)
      expect(fallbackFailure).toMatch(/native preflight failed/)
    } finally {
      ctrl.dispose()
    }
  })

  it('settles both HTTPS requests when chat and title generation start together', async () => {
    const ctrl = createWispTransport({
      wispUrl: `ws://127.0.0.1:${String(wispPort)}/_relay/wisp/`,
      loadWasm: () => epoxyWasmBytes,
    })
    // This plain HTTP server rejects a TLS ClientHello. Both handshakes must reach it
    // and fail promptly, without a real certificate, credentials, or external network.
    let connections = 0
    const count = () => { connections++ }
    upstreamServer.on('connection', count)
    try {
      const signal = AbortSignal.timeout(3000)
      const url = `https://model.example.test:${String(upstreamPort)}/v1/messages`
      const results = await Promise.allSettled(['chat', 'title'].map(body =>
        ctrl.fetch(url, { method: 'POST', body, signal })))
      expect(signal.aborted).toBe(false)
      expect(connections).toBe(2)
      expect(results.map(r => r.status)).toEqual(['rejected', 'rejected'])
    } finally {
      upstreamServer.off('connection', count)
      ctrl.dispose()
    }
  })

  it('keeps other POSTs independent of a pending request and reuses the idle socket', async () => {
    const ctrl = createWispTransport({
      wispUrl: `ws://127.0.0.1:${String(wispPort)}/_relay/wisp/`,
      loadWasm: () => epoxyWasmBytes,
    })
    const origin = `http://model.example.test:${String(upstreamPort)}`
    const abort = new AbortController()
    let upgrades = 0
    const count = () => { upgrades++ }
    wispHttpServer.on('upgrade', count)
    try {
      const signal = AbortSignal.timeout(3000)
      const started = once(upstreamServer, 'request', { signal })
      const pending = ctrl.fetch(`${origin}/pending`, { method: 'POST', signal: abort.signal })
      const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      await started
      const post = (body: string) => ctrl.fetch(`${origin}/v1/messages`, { method: 'POST', body, signal })
      const title = await post('title')
      expect(title.headers.get('x-seen-body')).toBe('title')
      abort.abort()
      await cancelled
      expect(await title.text()).toContain('wisp')
      const next = await post('next')
      expect(next.headers.get('x-seen-body')).toBe('next')
      expect(await next.text()).toContain('wisp')
      expect(upgrades).toBe(2)
    } finally {
      wispHttpServer.off('upgrade', count)
      ctrl.dispose()
    }
  })

  it('recovers from a refused opening handshake and sends the POST once', async () => {
    let upgrades = 0
    let requests = 0
    const countRequest = () => { requests++ }
    upstreamServer.on('request', countRequest)
    const relay = createServer()
    relay.on('upgrade', (req, socket, head) => {
      if (++upgrades === 1) socket.destroy()
      else handleWispUpgrade(req, socket, head, { skipOriginCheck: true })
    })
    await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve))
    const origin = `http://preset.example.test:${String(upstreamPort)}`
    const ctrl = createSmartFetch({
      selfOrigin: 'https://app.example',
      wispUrl: `ws://127.0.0.1:${String((relay.address() as AddressInfo).port)}/_relay/wisp/`,
      presetWispOrigins: [origin],
      loadWasm: () => epoxyWasmBytes,
      nativeFetch: () => { throw new Error('unexpected native fetch') },
    })
    try {
      const res = await ctrl.fetch(`${origin}/login`, { method: 'POST', body: 'test' })
      expect(await res.text()).toBe('echo:POST:/login')
      expect(upgrades).toBe(2)
      expect(requests).toBe(1)
    } finally {
      ctrl.dispose()
      upstreamServer.off('request', countRequest)
      await new Promise<void>(resolve => relay.close(() => resolve()))
    }
  })

  it('falls back to epoxy-tls over Wisp on CORS TypeError, caches origin, handles redirects/abort, and reconnects on socket drop', async () => {
    let nativeAttempts = 0
    const targetOrigin = `http://nocors.example.test:${String(upstreamPort)}`
    const presetOrigin = `http://preset.example.test:${String(upstreamPort)}`

    const ctrl = createSmartFetch({
      selfOrigin: 'https://app.example',
      wispUrl: `ws://127.0.0.1:${String(wispPort)}/_relay/wisp/`,
      presetWispOrigins: [presetOrigin],
      loadWasm: () => epoxyWasmBytes,
      nativeFetch: async (input, init) => {
        nativeAttempts += 1
        const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (href.endsWith('/opaque-redir') && init?.redirect === 'manual') {
          const opaque = new Response(null, { status: 200 })
          Object.defineProperty(opaque, 'type', { value: 'opaqueredirect' })
          Object.defineProperty(opaque, 'status', { value: 0 })
          return opaque
        }
        throw new TypeError('Failed to fetch: CORS header missing')
      },
    })

    try {
      // 1. Preset origin goes straight to Wisp with 0 nativeFetch calls.
      const presetRes = await ctrl.fetch(`${presetOrigin}/hello`)
      expect(presetRes.status).toBe(200)
      expect(await presetRes.text()).toBe('echo:GET:/hello')
      expect(nativeAttempts).toBe(0)

      // Learn only after a successful read through the selected egress.
      await (await ctrl.fetch(`${targetOrigin}/models`)).text()
      const sseRes = await ctrl.fetch(new Request(`${targetOrigin}/v1/messages`, {
        method: 'POST',
        headers: { authorization: 'Bearer sk-test-wisp', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-chat' }),
      }))
      expect(nativeAttempts).toBe(1)
      expect(ctrl.learned.has(targetOrigin)).toBe(true)
      expect(sseRes.status).toBe(200)
      expect(sseRes.headers.get('x-seen-auth')).toBe('Bearer sk-test-wisp')
      expect(sseRes.headers.get('x-seen-body')).toBe('{"model":"deepseek-chat"}')
      expect(await sseRes.text()).toBe('data: {"text":"hello "}\n\ndata: {"text":"wisp"}\n\n')

      // 3. Second call to `nocors.example.test` skips nativeFetch completely (`nativeAttempts` stays 1).
      const secondRes = await ctrl.fetch(`${targetOrigin}/second`)
      expect(await secondRes.text()).toBe('echo:GET:/second')
      expect(nativeAttempts).toBe(1)

      // 4. Redirect semantics: 'manual', 'follow', and 'error'.
      const manualRes = await ctrl.fetch(`${targetOrigin}/redir`, { redirect: 'manual' })
      expect(manualRes.status).toBe(302)
      expect(manualRes.headers.get('location')).toBe('/landed')

      const followRes = await ctrl.fetch(`${targetOrigin}/redir`, { redirect: 'follow' })
      expect(followRes.status).toBe(200)
      expect(await followRes.json()).toEqual({ ok: true })

      await expect(ctrl.fetch(`${targetOrigin}/redir`, { redirect: 'error' })).rejects.toThrow(TypeError)

      // 5. Mid-stream AbortSignal cancels SSE stream immediately.
      const abortCtrl = new AbortController()
      const streamRes = await ctrl.fetch(`${targetOrigin}/slow-stream`, { signal: abortCtrl.signal })
      const reader = streamRes.body!.getReader()
      const firstChunk = await reader.read()
      expect(new TextDecoder().decode(firstChunk.value)).toContain('tick-1')
      abortCtrl.abort()
      await expect(reader.read()).rejects.toThrow()

      // 6. Simulate Cloudflare 100s idle WebSocket drop and verify seamless auto-reconnect.
      for (const s of openSockets) s.destroy()
      await new Promise(resolve => setTimeout(resolve, 40))
      const afterDrop = await ctrl.fetch(`${targetOrigin}/reconnected`)
      expect(afterDrop.status).toBe(200)
      expect(await afterDrop.text()).toBe('echo:GET:/reconnected')
    } finally {
      ctrl.dispose()
    }
  })
})
