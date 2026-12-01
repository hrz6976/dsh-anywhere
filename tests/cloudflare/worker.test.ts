/**
 * Cloudflare Workers runtime (`workerd` via `@cloudflare/vitest-plugin`) integration tests for
 * `src/edge/worker.js`:
 *
 * - R2 `/distros/*` HTTP Range streaming (`206 Partial Content`, `Content-Range`, `HEAD`, `ETag`,
 *   `immutable`, suffix ranges, `404`, `405`, path traversal `400`).
 * - `/_relay/` Wisp-only gateway: `GET /_relay/` health usage text, and `404` on removed legacy
 *   HTTP proxy endpoints (`/_relay/fetch`, `/_relay/platform/*`, `/_relay/harness/*`, `/_relay/pkg/*`, `/_relay/git/*`).
 * - `/_relay/wisp/` edge gates (`WISP_DISABLED=1` kill switch, Origin check, `426` non-upgrade,
 *   and routing into the single named `WispContainer` Durable Object `idFromName('wisp')`).
 * - Static `[assets]` serving and loopback-only `/oauth/callback`.
 */
import { SELF, env } from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import worker from '../../src/edge/worker.js'

interface TestEnv {
  DISTROS: {
    put(key: string, value: Uint8Array | ArrayBuffer | string): Promise<unknown>
    delete(key: string): Promise<void>
  }
  WISP: {
    idFromName(name: string): unknown
    get(id: unknown): { fetch(req: Request): Promise<Response> }
  }
  ASSETS: { fetch(req: Request): Promise<Response> }
  WISP_DISABLED: string
}

const testEnv = env as unknown as TestEnv

/** Build a synthetic 4 KiB EROFS-shaped fixture with `KWDISTRO` header + EROFS superblock magic. */
function makeErofsFixture(): Uint8Array {
  const buf = new Uint8Array(4096)
  for (let i = 0; i < buf.length; i += 1) buf[i] = i & 0xff
  // Offset 0..128: KWDISTRO header
  buf.fill(0, 0, 128)
  buf.set(new TextEncoder().encode('KWDISTRO'), 0)
  const dv = new DataView(buf.buffer)
  dv.setUint32(8, 1, true)
  dv.setUint32(12, 128, true)
  dv.setBigUint64(16, BigInt(buf.byteLength), true)
  dv.setBigUint64(24, BigInt(buf.byteLength), true)
  buf.set(new TextEncoder().encode('alpine'), 32)
  buf.set(new TextEncoder().encode('alpine-fixture-test'), 64)
  // Offset 1024: EROFS superblock magic 0xe0f5e1e2 LE
  dv.setUint32(1024, 0xe0f5e1e2, true)
  return buf
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Cloudflare R2 /distros/* Range streaming', () => {
  it('serves full 200, HEAD, byte ranges (206), suffix ranges, and rejects invalid requests', async () => {
    const fixture = makeErofsFixture()
    await testEnv.DISTROS.put('distros/fixture.erofs', fixture)

    // 1. Full GET
    const fullRes = await SELF.fetch('https://dsh.1919114.xyz/distros/fixture.erofs')
    expect(fullRes.status).toBe(200)
    expect(fullRes.headers.get('accept-ranges')).toBe('bytes')
    expect(fullRes.headers.get('content-type')).toBe('application/octet-stream')
    expect(fullRes.headers.get('cache-control')).toContain('immutable')
    expect(fullRes.headers.get('etag')).toBeTruthy()
    expect(fullRes.headers.get('content-length')).toBe(String(fixture.byteLength))
    const fullBytes = new Uint8Array(await fullRes.arrayBuffer())
    expect(fullBytes).toEqual(fixture)

    // 2. HEAD
    const headRes = await SELF.fetch('https://dsh.1919114.xyz/distros/fixture.erofs', { method: 'HEAD' })
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get('content-length')).toBe(String(fixture.byteLength))
    expect((await headRes.arrayBuffer()).byteLength).toBe(0)

    // 3. Range 0-127 (KWDISTRO header)
    const hdrRes = await SELF.fetch('https://dsh.1919114.xyz/distros/fixture.erofs', {
      headers: { range: 'bytes=0-127' },
    })
    expect(hdrRes.status).toBe(206)
    expect(hdrRes.headers.get('content-range')).toBe(`bytes 0-127/${String(fixture.byteLength)}`)
    expect(hdrRes.headers.get('content-length')).toBe('128')
    const hdrBytes = new Uint8Array(await hdrRes.arrayBuffer())
    expect(new TextDecoder().decode(hdrBytes.subarray(0, 8))).toBe('KWDISTRO')

    // 4. Range 1024-1027 (EROFS superblock magic)
    const sbRes = await SELF.fetch('https://dsh.1919114.xyz/distros/fixture.erofs', {
      headers: { range: 'bytes=1024-1027' },
    })
    expect(sbRes.status).toBe(206)
    expect(sbRes.headers.get('content-range')).toBe(`bytes 1024-1027/${String(fixture.byteLength)}`)
    const sbBytes = new Uint8Array(await sbRes.arrayBuffer())
    expect(new DataView(sbBytes.buffer).getUint32(0, true)).toBe(0xe0f5e1e2)

    // 5. Suffix range (last 64 bytes)
    const suffixRes = await SELF.fetch('https://dsh.1919114.xyz/distros/fixture.erofs', {
      headers: { range: 'bytes=-64' },
    })
    expect(suffixRes.status).toBe(206)
    const suffixBytes = new Uint8Array(await suffixRes.arrayBuffer())
    expect(suffixBytes).toEqual(fixture.subarray(fixture.byteLength - 64))

    // 6. Missing object -> 404, POST -> 405, traversal -> 400
    expect((await SELF.fetch('https://dsh.1919114.xyz/distros/missing.erofs')).status).toBe(404)
    expect((await SELF.fetch('https://dsh.1919114.xyz/distros/fixture.erofs', { method: 'POST' })).status).toBe(405)
    expect((await SELF.fetch('https://dsh.1919114.xyz/distros/a/..b/x')).status).toBe(400)

    // 7. WASM & JS assets under /distros/wasm/* receive accurate Content-Type headers for streaming compilation & ESM import()
    await testEnv.DISTROS.put('distros/wasm/ffmpeg/ffmpeg-core.wasm', new Uint8Array([0x00, 0x61, 0x73, 0x6d]))
    await testEnv.DISTROS.put('distros/wasm/ffmpeg/ffmpeg-core.js', 'export default () => {}\n')
    const wasmRes = await SELF.fetch('https://dsh.1919114.xyz/distros/wasm/ffmpeg/ffmpeg-core.wasm')
    expect(wasmRes.status).toBe(200)
    expect(wasmRes.headers.get('content-type')).toBe('application/wasm')
    const jsRes = await SELF.fetch('https://dsh.1919114.xyz/distros/wasm/ffmpeg/ffmpeg-core.js')
    expect(jsRes.status).toBe(200)
    expect(jsRes.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
  })
})

describe('Cloudflare Worker /_relay/* Wisp-only gateway', () => {
  it('serves Wisp-only usage text on GET /_relay/ and returns 404 for removed HTTP proxy routes', async () => {
    const res = await SELF.fetch('https://dsh.1919114.xyz/_relay/')
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('/_relay/wisp/')
    expect(body).not.toContain('/_relay/fetch')
    expect(body).not.toContain('/_relay/platform/')
    expect(body).not.toContain('/_relay/harness/')
    expect(body).not.toContain('/_relay/pkg/')
    expect(body).not.toContain('/_relay/git/')

    for (const removed of [
      '/_relay/fetch?url=https%3A%2F%2Fexample.com',
      '/_relay/platform/v1/ping',
      '/_relay/harness/api/ping',
      '/_relay/pkg/alpine/index',
      '/_relay/git/github.com/org/repo/info/refs',
    ]) {
      const r = await SELF.fetch(`https://dsh.1919114.xyz${removed}`, {
        headers: { origin: 'https://dsh.1919114.xyz' },
      })
      expect(r.status, removed).toBe(404)
    }
  })
})

describe('Cloudflare Worker /_relay/wisp/ edge gates and WispContainer Durable Object', () => {
  it('enforces WISP_DISABLED kill switch, Origin check, Upgrade header, and DO forwarding', async () => {
    // 1. Kill switch via worker.fetch with WISP_DISABLED="1"
    const killed = await worker.fetch(
      new Request('https://dsh.1919114.xyz/_relay/wisp/', {
        headers: { origin: 'https://dsh.1919114.xyz', upgrade: 'websocket' },
      }),
      { ...testEnv, WISP_DISABLED: '1' },
    )
    expect(killed.status).toBe(503)

    // 2. Disallowed Origin -> 403
    const badOrigin = await SELF.fetch('https://dsh.1919114.xyz/_relay/wisp/', {
      headers: { origin: 'https://evil.example', upgrade: 'websocket' },
    })
    expect(badOrigin.status).toBe(403)

    // 3. Non-WebSocket request -> 426 Upgrade Required
    const noUpgrade = await SELF.fetch('https://dsh.1919114.xyz/_relay/wisp/', {
      headers: { origin: 'https://dsh.1919114.xyz' },
    })
    expect(noUpgrade.status).toBe(426)

    // 4. Valid Upgrade reaches WispContainer DO `idFromName('wisp')` cleanly.
    let routedName = ''
    const mockDoEnv = {
      ...testEnv,
      WISP: {
        idFromName(name: string) { routedName = name; return { name } },
        get() {
          return {
            async fetch(req: Request) {
              return new Response(`routed:${routedName}:${new URL(req.url).pathname}`, { status: 200 })
            },
          }
        },
      },
    }
    const routed = await worker.fetch(
      new Request('https://dsh.1919114.xyz/_relay/wisp/', {
        headers: { origin: 'https://dsh.1919114.xyz', upgrade: 'websocket' },
      }),
      mockDoEnv,
    )
    expect(routed.status).toBe(200)
    expect(await routed.text()).toBe('routed:wisp:/_relay/wisp/')

    // Also verify real WispContainer DO binding responds cleanly when ctx.container is absent in Miniflare.
    const realStub = testEnv.WISP.get(testEnv.WISP.idFromName('wisp'))
    const doRes = await realStub.fetch(new Request('https://dsh.1919114.xyz/_relay/wisp/', {
      headers: { origin: 'https://dsh.1919114.xyz', upgrade: 'websocket' },
    }))
    expect(doRes.status).toBe(503)
    expect(await doRes.text()).toContain('Wisp container binding unavailable')
  })
})

describe('Cloudflare Worker static assets and /oauth/callback', () => {
  it('serves /oauth/callback only on loopback origins and serves dist/ via ASSETS', async () => {
    const loopbackCb = await SELF.fetch('http://127.0.0.1:4319/oauth/callback?code=abc&state=xyz')
    expect(loopbackCb.status).toBe(200)
    expect(loopbackCb.headers.get('cache-control')).toBe('no-store')
    expect(await loopbackCb.text()).toContain('dsh-browser-oauth-callback')

    const prodAssets = await SELF.fetch('https://dsh.1919114.xyz/index.html')
    expect(prodAssets.status).toBe(200)
    expect(await prodAssets.text()).toContain('DeepSeek Harness')

    // Verify /vm/distro-manifest.json and 206 Range slicing on Static Assets `/vm/alpine-core.<hash>.erofs`
    const manifestRes = await SELF.fetch('https://dsh.1919114.xyz/vm/distro-manifest.json')
    expect(manifestRes.status).toBe(200)
    const manifest = await manifestRes.json() as { core: string; pythonExtra: string }
    const coreUrl = new URL(manifest.core, 'https://dsh.1919114.xyz/dsh-browser/').href
    const coreProbe = await SELF.fetch(coreUrl, { headers: { range: 'bytes=0-127' } })
    expect(coreProbe.status).toBe(206)
    expect(coreProbe.headers.get('accept-ranges')).toBe('bytes')
    expect(coreProbe.headers.get('cache-control')).toContain('immutable')
    expect(coreProbe.headers.get('content-range')).toMatch(/^bytes 0-127\/\d+$/)
    const probeBytes = new Uint8Array(await coreProbe.arrayBuffer())
    expect(new TextDecoder().decode(probeBytes.subarray(0, 8))).toBe('KWDISTRO')
  })
})
