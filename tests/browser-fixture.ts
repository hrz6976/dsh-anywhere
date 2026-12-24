import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test'

/** Override Playwright's incognito context with an isolated persistent profile so OPFS works. */
export const test = base.extend<{ context: BrowserContext; page: Page }>({
  context: async ({ browserName, channel, locale, viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, launchOptions }, use) => {
    const profile = mkdtempSync(join(tmpdir(), `dsh-e2e-${browserName}-`))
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
      if (browserName === 'chromium' && process.env.DSH_TEST_CHROME) {
        const major = process.env.DSH_TEST_CHROME
        expect(context.browser()?.version().split('.')[0]).toBe(major)
        const page = context.pages()[0]
        expect(await page.evaluate(() => 'promising' in WebAssembly && 'Suspending' in WebAssembly)).toBe(major !== '116')
        if (major === '126') {
          await page.addLocatorHandler(page.locator('#exnref-hint'), hint => hint.locator('button.dismiss').click())
        }
      }
      await use(context)
    } finally {
      await context.close()
      rmSync(profile, { recursive: true, force: true })
    }
  },
  page: async ({ context, browserName, baseURL }, use) => {
    const page = context.pages()[0] ?? await context.newPage()
    // Playwright's WebKit can retain OPFS across temporary profiles: reset once the boot settles,
    // then leave the page so the reset-pass Worker exits before the test starts.
    if (browserName === 'webkit') {
      await page.goto(baseURL ?? '/')
      await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })
      await page.evaluate(() => (globalThis as unknown as { __DSH_BROWSER__: { resetStorage(): Promise<unknown> } }).__DSH_BROWSER__.resetStorage())
      await page.goto('about:blank')
    }
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    await use(page)
    expect(errors, `unexpected page errors: ${errors.join(' | ')}`).toEqual([])
  },
})
