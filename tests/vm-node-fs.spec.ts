/**
 * Layer 0.3a E2E verification for `src/worker/vm/node-fs-router.ts`:
 * - Routed `node:fs/promises` + `createReadStream` + `opendir` + `FileHandle` (`O_CREAT|O_EXCL`)
 * - `{ bigint: true }` stats, symlink `lstat`/`Dirent`, `mkdtemp` under `/tmp/dsh-guest`
 * - Cross-store `copyFile` (guest <-> host) and strict `EXDEV` on cross-store `rename`/`link`
 * - `realpathSync.native` presence and guest-path `*Sync` diagnostic call logging
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test'

interface NodeFsProbeResult {
  text: string
  real: string
  streamed: string
  biIsBigInt: boolean
  isSym: boolean
  direntSummary: Array<{ name: string; f: boolean; s: boolean }>
  opendirNames: string[]
  fhSize: number
  exclCode: string | null
  hostRead: string
  renameExdev: string | null
  linkExdev: string | null
  guestTmpPrefixOk: boolean
  hasNativeRealpathSync: boolean
  loggedOps: string[]
}

interface NodeFsWindow {
  __DSH_BROWSER__: {
    vmStatus(): Promise<{ support: { ok: boolean; problems: string[] } }>
    vmNodeFsProbe(): Promise<NodeFsProbeResult>
    vmStop(): Promise<{ stopped: boolean }>
  }
}

const test = base.extend<{ context: BrowserContext; page: Page }>({
  context: async ({ browserName, channel, locale, viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, launchOptions }, use) => {
    const profile = mkdtempSync(join(tmpdir(), `dsh-nodefs-e2e-${browserName}-`))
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

test('Layer 0.3a: node-fs-router bridges guest roots, streams, EXDEV, and sync logging', async ({ page, browserName }) => {
  await page.goto('/')
  await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })

  const status = await page.evaluate(() => (globalThis as unknown as NodeFsWindow).__DSH_BROWSER__.vmStatus())
  test.skip(!status.support.ok, `${browserName} lacks Wasm JSPI support`)

  const res = await page.evaluate(() => (globalThis as unknown as NodeFsWindow).__DSH_BROWSER__.vmNodeFsProbe())

  expect(res.text).toBe('0123456789abcdef')
  expect(res.real).toBe('/workspaces/default/nodefs-probe/hello.txt')
  expect(res.streamed).toBe('456789')
  expect(res.biIsBigInt).toBe(true)
  expect(res.isSym).toBe(true)
  expect(res.direntSummary).toEqual([
    { name: 'hello.txt', f: true, s: false },
    { name: 'sym.txt', f: false, s: true },
  ])
  expect(res.opendirNames).toEqual(['hello.txt', 'sym.txt'])
  expect(res.fhSize).toBe(11)
  expect(res.exclCode).toBe('EEXIST')
  expect(res.hostRead).toBe('staged-body')
  expect(res.renameExdev).toBe('EXDEV')
  expect(res.linkExdev).toBe('EXDEV')
  expect(res.guestTmpPrefixOk).toBe(true)
  expect(res.hasNativeRealpathSync).toBe(true)
  expect(res.loggedOps).toEqual(['existsSync', 'realpathSync.native'])

  await page.evaluate(() => (globalThis as unknown as NodeFsWindow).__DSH_BROWSER__.vmStop())
})
