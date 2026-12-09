/**
 * Cloudflare Workers runtime (`workerd` via `@cloudflare/vitest-plugin`) integration tests for
 * `src/edge/worker.js`:
 *
 * - Static `[assets]` serving, loopback-only `/oauth/callback`, and ensuring removed `/_relay/*`
 *   Wisp endpoints and R2-only artifacts are not served through the Worker.
 */
import { SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'

describe('Cloudflare Worker static assets and /oauth/callback', () => {
  it('returns 404 for removed /_relay/* Wisp endpoints', async () => {
    for (const removed of ['/_relay/', '/_relay/wisp/', '/_relay/fetch']) {
      const res = await SELF.fetch(`https://dsh.1919114.xyz${removed}`)
      expect(res.status, removed).toBe(404)
    }
  })

  it('serves /oauth/callback only on loopback origins and serves dist/ via ASSETS', async () => {
    const loopbackCb = await SELF.fetch('http://127.0.0.1:4319/oauth/callback?code=abc&state=xyz')
    expect(loopbackCb.status).toBe(200)
    expect(loopbackCb.headers.get('cache-control')).toBe('no-store')
    expect(await loopbackCb.text()).toContain('dsh-browser-oauth-callback')

    const nonLoopbackCb = await SELF.fetch('https://dsh.1919114.xyz/oauth/callback?code=abc')
    expect(nonLoopbackCb.status).toBe(404)

    const prodAssets = await SELF.fetch('https://dsh.1919114.xyz/index.html')
    expect(prodAssets.status).toBe(200)
    expect(await prodAssets.text()).toContain('DeepSeek Harness')

    const manifest = await (await SELF.fetch('https://dsh.1919114.xyz/vm/distro-manifest.json')).json() as {
      core: string
      index: string
      tailscale?: { wasm: string; wasmExecJs: string }
    }
    expect(manifest.core).toMatch(/^alpine-core\.[a-f0-9]{16}\.erofs$/)
    expect(manifest.index).toMatch(/^index\.[a-f0-9]{16}\.json$/)

    // R2 objects are served directly from the R2 custom domain and excluded from Workers Static Assets.
    for (const r2Key of [manifest.core, manifest.index, ...(manifest.tailscale ? [manifest.tailscale.wasm] : [])]) {
      expect((await SELF.fetch(`https://dsh.1919114.xyz/${r2Key}`)).status, r2Key).toBe(404)
    }
  })
})
