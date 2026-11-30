/**
 * Layer 0.2 E2E verification & benchmark for `dsh-fsd` + `GuestFsClient`:
 * - Static aarch64 `dsh-fsd` installation, RSS, and cold start
 * - Binary-safe reads/ranges, atomic createIfAbsent/replaceIfVersion guards
 * - `openat2` sandbox confinement (outside root, read-only, symlink parent & leaf escape)
 * - Single-directory `inotify` push delivery when guest bash mutates files
 * - Single-RPC `list` (+stat) latency for 1 & 100 entries (idle vs. CPU-busy guest)
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test'

interface VmFsProbeResult {
  spawnMs: number
  ping: { pid: number; rssKb: number }
  resMissing: { targetKey: string; exists: boolean }
  w1Op: string
  w2Op: string
  dupCode: string | null
  staleCode: string | null
  rFullBytes: number[]
  rRangeBytes: number[]
  deniedOutside: string | null
  deniedReadOnly: string | null
  deniedSymlinkParent: string | null
  deniedSymlinkLeaf: string | null
  copyText: string
  watchDelivered: boolean
  watchEventsCount: number
  list1Count: number
  list100Count: number
  list100First: string | null
  list100Last: string | null
  list100HasVersion: boolean
  bench: {
    idle1: { p50: number; p99: number }
    idle100: { p50: number; p99: number }
    busy1: { p50: number; p99: number }
    busy100: { p50: number; p99: number }
  }
}

interface VmFsWindow {
  __DSH_BROWSER__: {
    vmStatus(): Promise<{ support: { ok: boolean; problems: string[] } }>
    vmFsProbe(): Promise<VmFsProbeResult>
    vmStop(): Promise<{ stopped: boolean }>
  }
}

const test = base.extend<{ context: BrowserContext; page: Page }>({
  context: async ({ browserName, channel, locale, viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, launchOptions }, use) => {
    const profile = mkdtempSync(join(tmpdir(), `dsh-fsd-e2e-${browserName}-`))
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

test('Layer 0.2: dsh-fsd atomic ops, openat2 confinement, inotify, and idle/busy benchmarks', async ({ page, browserName }) => {
  await page.goto('/')
  await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })

  const status = await page.evaluate(() => (globalThis as unknown as VmFsWindow).__DSH_BROWSER__.vmStatus())
  test.skip(!status.support.ok, `${browserName} lacks Wasm JSPI support`)

  const result = await page.evaluate(() => (globalThis as unknown as VmFsWindow).__DSH_BROWSER__.vmFsProbe())
  console.log(`[dsh-fsd ${browserName}]`, JSON.stringify({ spawnMs: result.spawnMs, ping: result.ping, bench: result.bench }))

  expect(result.ping.pid).toBeGreaterThan(0)
  expect(result.ping.rssKb).toBeGreaterThan(0)
  expect(result.ping.rssKb).toBeLessThan(4096)

  expect(result.resMissing).toEqual({ targetKey: '/workspaces/default/fsd-probe/sub/new.txt', exists: false })
  expect(result.w1Op).toBe('create')
  expect(result.w2Op).toBe('update')
  expect(result.dupCode).toBe('FS_ALREADY_EXISTS')
  expect(result.staleCode).toBe('FS_STALE_VERSION')
  expect(result.rFullBytes).toEqual([0, 1, 2, 127, 128, 255, 10])
  expect(result.rRangeBytes).toEqual([2, 127, 128])

  expect(result.deniedOutside).toBe('FS_SANDBOX_DENIED')
  expect(result.deniedReadOnly).toBe('FS_SANDBOX_DENIED')
  expect(result.deniedSymlinkParent).toBe('FS_SANDBOX_DENIED')
  expect(result.deniedSymlinkLeaf).toBe('FS_SANDBOX_DENIED')

  expect(result.copyText).toBe('v2')
  expect(result.watchDelivered).toBe(true)
  expect(result.watchEventsCount).toBeGreaterThan(0)

  expect(result.list1Count).toBe(1)
  expect(result.list100Count).toBe(100)
  expect(result.list100First).toBe('f000.txt')
  expect(result.list100Last).toBe('f099.txt')
  expect(result.list100HasVersion).toBe(true)

  await page.evaluate(() => (globalThis as unknown as VmFsWindow).__DSH_BROWSER__.vmStop())
})
