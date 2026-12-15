/**
 * Cloudflare Workers runtime (`workerd` via `@cloudflare/vitest-plugin`) integration tests for
 * `src/edge/worker.js`:
 *
 * - `/_relay/` Wisp-only gateway: `GET /_relay/` health usage text, and `404` on removed legacy
 *   HTTP proxy endpoints (`/_relay/fetch`, `/_relay/platform/*`, `/_relay/harness/*`, `/_relay/pkg/*`, `/_relay/git/*`).
 * - `/_relay/wisp/` edge gates (`WISP_DISABLED=1` kill switch, Origin check, `426` non-upgrade,
 *   and routing into the single named `WispContainer` Durable Object `idFromName('wisp')`).
 * - Static `[assets]` serving, loopback-only `/oauth/callback`, and ensuring R2 objects are never
 *   proxied through the Worker.
 */
import { SELF, env } from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import pkg from '../../package.json' with { type: 'json' }
import worker from '../../src/edge/worker.js'

const APP_ORIGIN = pkg.config.allowedOrigins[0]!

interface TestEnv {
  WISP: {
    idFromName(name: string): unknown
    get(id: unknown): { fetch(req: Request): Promise<Response> }
  }
  ASSETS: { fetch(req: Request): Promise<Response> }
  WISP_DISABLED: string
}

const testEnv = env as unknown as TestEnv

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Cloudflare Worker /_relay/* Wisp-only gateway', () => {
  it('serves Wisp-only usage text on GET /_relay/ and returns 404 for removed HTTP proxy routes', async () => {
    const res = await SELF.fetch(`${APP_ORIGIN}/_relay/`)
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
      const r = await SELF.fetch(`${APP_ORIGIN}${removed}`, {
        headers: { origin: APP_ORIGIN },
      })
      expect(r.status, removed).toBe(404)
    }
  })
})

describe('Cloudflare Worker /_relay/wisp/ edge gates and WispContainer Durable Object', () => {
  it('enforces WISP_DISABLED kill switch, Origin check, Upgrade header, and DO forwarding', async () => {
    // 1. Kill switch via worker.fetch with WISP_DISABLED="1"
    const killed = await worker.fetch(
      new Request(`${APP_ORIGIN}/_relay/wisp/`, {
        headers: { origin: APP_ORIGIN, upgrade: 'websocket' },
      }),
      { ...testEnv, WISP_DISABLED: '1' },
    )
    expect(killed.status).toBe(503)

    // 2. Disallowed Origin -> 403
    const badOrigin = await SELF.fetch(`${APP_ORIGIN}/_relay/wisp/`, {
      headers: { origin: 'https://evil.example', upgrade: 'websocket' },
    })
    expect(badOrigin.status).toBe(403)

    // 2b. ALLOWED_ORIGINS env override admits a custom cross-origin caller
    const overriddenOrigin = await worker.fetch(
      new Request('https://worker-host.example/_relay/wisp/', {
        headers: { origin: 'https://custom.example' },
      }),
      { ...testEnv, ALLOWED_ORIGINS: 'https://custom.example, https://other.example' },
    )
    expect(overriddenOrigin.status).toBe(426)
    const rejectedWhenOverridden = await worker.fetch(
      new Request('https://worker-host.example/_relay/wisp/', {
        headers: { origin: APP_ORIGIN },
      }),
      { ...testEnv, ALLOWED_ORIGINS: 'https://custom.example' },
    )
    expect(rejectedWhenOverridden.status).toBe(403)

    // 3. Non-WebSocket request -> 426 Upgrade Required
    const noUpgrade = await SELF.fetch(`${APP_ORIGIN}/_relay/wisp/`, {
      headers: { origin: APP_ORIGIN },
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
      new Request(`${APP_ORIGIN}/_relay/wisp/`, {
        headers: { origin: APP_ORIGIN, upgrade: 'websocket' },
      }),
      mockDoEnv,
    )
    expect(routed.status).toBe(200)
    expect(await routed.text()).toBe('routed:wisp:/_relay/wisp/')

    // Also verify real WispContainer DO binding responds cleanly when ctx.container is absent in Miniflare.
    const realStub = testEnv.WISP.get(testEnv.WISP.idFromName('wisp'))
    const doRes = await realStub.fetch(new Request(`${APP_ORIGIN}/_relay/wisp/`, {
      headers: { origin: APP_ORIGIN, upgrade: 'websocket' },
    }))
    expect(doRes.status).toBe(503)
    expect(await doRes.text()).toContain('Wisp container binding unavailable')
  })
})

describe('Cloudflare Worker static assets and /oauth/callback', () => {
  it('isolates the app, its workers and the loopback sign-in callback', async () => {
    for (const url of [
      APP_ORIGIN + '/',
      APP_ORIGIN + '/sw.js',
      APP_ORIGIN + '/dsh-browser/worker.js?v=test',
      APP_ORIGIN + '/dsh-browser/edge-worker.js?v=test',
      APP_ORIGIN + '/dsh-browser/wasmer/dist/browser-worker.js',
      'http://127.0.0.1:4319/oauth/callback?code=abc&state=xyz',
    ]) {
      const res = await SELF.fetch(url)
      expect(res.status, url).toBe(200)
      expect(res.headers.get('cross-origin-opener-policy'), url).toBe('same-origin')
      expect(res.headers.get('cross-origin-embedder-policy'), url).toBe('require-corp')
      await res.body?.cancel()
    }
  })

  it('serves /oauth/callback only on loopback origins and serves dist/ via ASSETS', async () => {
    const loopbackCb = await SELF.fetch('http://127.0.0.1:4319/oauth/callback?code=abc&state=xyz')
    expect(loopbackCb.status).toBe(200)
    expect(loopbackCb.headers.get('cache-control')).toBe('no-store')
    expect(await loopbackCb.text()).toContain('dsh-browser-oauth-callback')

    const prodAssets = await SELF.fetch(`${APP_ORIGIN}/index.html`)
    expect(prodAssets.status).toBe(200)
    expect(await prodAssets.text()).toContain('DeepSeek Harness')

    const manifest = await (await SELF.fetch(`${APP_ORIGIN}/vm/distro-manifest.json`)).json() as { core: string; index: string; edge: string }
    expect(manifest.core).toMatch(/^alpine-core\.[a-f0-9]{16}\.erofs$/)
    expect(manifest.index).toMatch(/^index\.[a-f0-9]{16}\.json$/)
    expect(manifest.edge).toMatch(/^edge\.[a-f0-9]{16}\.webc\.gz$/)

    // R2 objects are served directly from the R2 custom domain and excluded from Workers Static Assets / Worker proxying.
    for (const r2Key of [manifest.core, manifest.index, manifest.edge, 'lazy/0000000000000000000000000000000000000000000000000000000000000000.tar.gz']) {
      expect((await SELF.fetch(`${APP_ORIGIN}/${r2Key}`)).status, r2Key).toBe(404)
    }
  })
})
