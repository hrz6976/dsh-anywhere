/**
 * Layer 2 E2E verification for Linux VM networking over `/_relay/wisp/` (`@mercuryworkshop/wisp-js/server`)
 * and direct CORS `fetchRoutes`:
 *
 * 1. Legacy HTTP proxy endpoints (`/_relay/fetch`, `/_relay/pkg/*`) are gone (`404`), while `/_relay/wisp/` enforces `426` on plain HTTP.
 * 2. Inside the browser Linux VM (`unkernel`), `curl https://example.com` succeeds over Wisp TCP (end-to-end TLS).
 * 3. Plain-HTTP `fetchRoute` for CORS-enabled `http://pypi.org/pypi/tabulate/json` goes directly through browser `fetch` (no Worker relay).
 * 4. Built-in Wisp SSRF blocks prevent guest TCP connections to link-local/metadata (`169.254.169.254`).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test'

interface NetTestWindow {
  __DSH_BROWSER__: {
    vmStatus(): Promise<{ support: { ok: boolean; problems: string[] } }>
    vmExec(file: string, args?: string[]): Promise<{ exitCode: number | null; stdout: string; stderr: string }>
    vmStop(): Promise<{ stopped: boolean }>
  }
}

const test = base.extend<{ context: BrowserContext; page: Page }>({
  context: async ({ browserName, channel, locale, viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, launchOptions }, use) => {
    const profile = mkdtempSync(join(tmpdir(), `dsh-net-e2e-${browserName}-`))
    const browserType = (await import('@playwright/test'))[browserName]
    const context = await browserType.launchPersistentContext(profile, {
      ...launchOptions,
      ...(locale ? { locale } : {}),
      ...(browserName === 'chromium' && channel ? { channel } : {}),
      ...(viewport ? { viewport } : {}),
      ...(userAgent ? { userAgent } : {}),
      ...(deviceScaleFactor ? { deviceScaleFactor } : {}),
      ...(isMobile !== undefined ? { isMobile } : {}),
      ...(hasTouch !== undefined ? { hasTouch } : {}),
    })
    try {
      await use(context)
    } finally {
      await context.close()
      rmSync(profile, { recursive: true, force: true })
    }
  },
  page: async ({ context }, use) => {
    const page = context.pages()[0] ?? await context.newPage()
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    await use(page)
    expect(errors, `unexpected page errors: ${errors.join(' | ')}`).toEqual([])
  },
})

test('Layer 2: Wisp-only gateway, direct CORS fetchRoute, guest HTTPS over /_relay/wisp/, and Wisp SSRF blocking', { tag: '@network' }, async ({ page, browserName }) => {
  test.setTimeout(90_000)
  await page.goto('/')
  await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })

  const status = await page.evaluate(() => (globalThis as unknown as NetTestWindow).__DSH_BROWSER__.vmStatus())
  test.skip(!status.support.ok, `${browserName} lacks Wasm JSPI support`)

  // 1. Verify legacy HTTP relay routes are 404 while /_relay/wisp/ returns 426 on non-WebSocket HTTP.
  const relayChecks = await page.evaluate(async () => {
    const wispPlain = await fetch('/_relay/wisp/')
    const legacyFetch = await fetch('/_relay/fetch?url=https%3A%2F%2Fexample.com')
    const legacyPkg = await fetch('/_relay/pkg/alpine/foo')
    return { wispStatus: wispPlain.status, fetchStatus: legacyFetch.status, pkgStatus: legacyPkg.status }
  })
  expect(relayChecks.wispStatus).toBe(426)
  expect(relayChecks.fetchStatus).toBe(404)
  expect(relayChecks.pkgStatus).toBe(404)

  // 2. Verify guest curl HTTPS works end-to-end through /_relay/wisp/ (TLS terminated inside Linux guest).
  const httpsRes = await page.evaluate(() =>
    (globalThis as unknown as NetTestWindow).__DSH_BROWSER__.vmExec('curl', [
      '-sS', '--max-time', '20', 'https://example.com/',
    ]),
  )
  expect(httpsRes.exitCode, httpsRes.stderr).toBe(0)
  expect(httpsRes.stdout).toContain('Example Domain')

  // 3. Verify guest plain-HTTP fetchRoute for CORS-enabled pypi.org goes directly through browser fetch.
  const pypiDirectRes = await page.evaluate(() =>
    (globalThis as unknown as NetTestWindow).__DSH_BROWSER__.vmExec('curl', [
      '-sSI', '--max-time', '20', 'http://pypi.org/pypi/tabulate/json',
    ]),
  )
  expect(pypiDirectRes.exitCode, pypiDirectRes.stderr).toBe(0)
  expect(pypiDirectRes.stdout).toMatch(/HTTP\/1\.[01] 200/)

  // 4. Verify Wisp blocks guest TCP connections to private/link-local/metadata IPs.
  const ssrfRes = await page.evaluate(() =>
    (globalThis as unknown as NetTestWindow).__DSH_BROWSER__.vmExec('curl', [
      '-sS', '--max-time', '5', 'http://169.254.169.254/latest/meta-data/',
    ]),
  )
  expect(ssrfRes.exitCode).not.toBe(0)

  await page.evaluate(() => (globalThis as unknown as NetTestWindow).__DSH_BROWSER__.vmStop())
})
