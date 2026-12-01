/**
 * Layer 0.1 E2E verification for the `unkernel` Linux VM inside `dsh-host`:
 * - HTTP Range (206) serving of `/alpine-core.<hash>.erofs` with the PWA Service Worker active
 * - Single-core UP `unkernel` boot in a nested Worker (`Linux aarch64`)
 * - Canonical bind mounts (`/workspaces`, `/dsh/home/attachments`, `/tmp/dsh-guest`)
 * - OPFS ext4 `/data` persistence across a full page reload and clean wipe on `resetStorage()`
 */
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test'

interface VmBrowserApiWindow {
  __DSH_BROWSER__: {
    resetStorage(): Promise<unknown>
    vmStatus(): Promise<{
      support: { ok: boolean; jspi: boolean; problems: string[] }
      opfs: boolean
      running: boolean
      backend: 'opfs' | null
      bootMs: number | null
    }>
    vmExec(
      file: string,
      args?: string[],
      opts?: { cwd?: string; env?: Record<string, string>; syncAfter?: boolean },
    ): Promise<{ exitCode: number | null; signal: number | null; stdout: string; stderr: string }>
    vmStop(): Promise<{ stopped: boolean }>
  }
}

const test = base.extend<{ context: BrowserContext; page: Page }>({
  context: async ({ browserName, channel, locale, viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, launchOptions }, use) => {
    const profile = mkdtempSync(join(tmpdir(), `dsh-vm-e2e-${browserName}-`))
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

test('Layer 0.1: UP unkernel boots Alpine, bind mounts are canonical, and OPFS persists across reload', async ({ page, browserName }) => {
  await page.goto('/')
  await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })

  // Verify HTTP 206 Range requests for the content-hashed core EROFS image succeed cleanly with SW active.
  const rangeCheck = await page.evaluate(async () => {
    const manifest = await (await fetch('/vm/distro-manifest.json')).json() as { core: string }
    const coreUrl = new URL(manifest.core, `${location.origin}/dsh-browser/`).href
    const r = await fetch(coreUrl, { headers: { Range: 'bytes=0-1023' } })
    const bytes = new Uint8Array(await r.arrayBuffer())
    const magic = new TextDecoder().decode(bytes.subarray(0, 8))
    return { status: r.status, contentRange: r.headers.get('content-range'), length: bytes.byteLength, magic }
  })
  expect(rangeCheck.status).toBe(206)
  expect(rangeCheck.contentRange).toMatch(/^bytes 0-1023\/\d+$/)
  expect(rangeCheck.length).toBe(1024)
  expect(rangeCheck.magic).toBe('KWDISTRO')

  // Check browser Wasm JSPI support before booting.
  const before = await page.evaluate(() => (globalThis as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmStatus())
  test.skip(
    !before.support.ok,
    `${browserName} lacks Wasm JSPI support: ${before.support.problems.join('; ')}`,
  )

  // Clean slate for OPFS disk before testing persistence.
  await page.evaluate(() => (globalThis as unknown as VmBrowserApiWindow).__DSH_BROWSER__.resetStorage())

  // Boot VM and verify uname + canonical bind mounts (realpath must NOT rewrite /workspaces to /data/workspaces).
  const uname = await page.evaluate(() => (globalThis as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmExec('uname', ['-sm']))
  expect(uname.exitCode).toBe(0)
  expect(uname.stderr).toBe('')
  expect(uname.stdout.trim()).toBe('Linux aarch64')

  const afterBoot = await page.evaluate(() => (globalThis as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmStatus())
  expect(afterBoot.running).toBe(true)
  expect(afterBoot.backend).toBe('opfs')
  expect(afterBoot.bootMs).not.toBeNull()

  const realpaths = await page.evaluate(() =>
    (globalThis as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmExec('sh', [
      '-ec',
      'printf "%s\\n%s\\n%s\\n" "$(realpath /workspaces/default)" "$(realpath /dsh/home/attachments)" "$(realpath /tmp/dsh-guest)"',
    ]))
  expect(realpaths.exitCode).toBe(0)
  expect(realpaths.stdout.trim().split('\n')).toEqual([
    '/workspaces/default',
    '/dsh/home/attachments',
    '/tmp/dsh-guest',
  ])

  // Write a marker file inside /workspaces/default and verify symlinks work on guest ext4.
  const write = await page.evaluate(() =>
    (globalThis as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmExec(
      'sh',
      ['-ec', 'printf "hello-opfs-ext4\\n" > /workspaces/default/persist.txt && ln -sf persist.txt /workspaces/default/link.txt'],
      { syncAfter: true },
    ))
  expect(write.exitCode).toBe(0)

  // Stop VM cleanly to release OPFS lock, reload the page, and confirm data survives on OPFS.
  await page.evaluate(() => (globalThis as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmStop())
  await page.reload()
  await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })

  const readBack = await page.evaluate(() =>
    (globalThis as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmExec('sh', [
      '-ec',
      'cat /workspaces/default/link.txt && readlink /workspaces/default/link.txt',
    ]))
  expect(readBack.exitCode).toBe(0)
  expect(readBack.stdout.trim()).toBe('hello-opfs-ext4\npersist.txt')

  // Verify resetStorage() stops the VM and wipes the persistent OPFS disk.
  await page.evaluate(() => (globalThis as unknown as VmBrowserApiWindow).__DSH_BROWSER__.resetStorage())
  const afterReset = await page.evaluate(() =>
    (globalThis as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmExec('sh', [
      '-c',
      'test -e /workspaces/default/persist.txt && echo EXISTS || echo GONE',
    ]))
  expect(afterReset.exitCode).toBe(0)
  expect(afterReset.stdout.trim()).toBe('GONE')

  await page.evaluate(() => (globalThis as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmStop())
})

test('kernel, Alpine and VFS overlap on cold start and work on offline reload', async ({ page, context, baseURL, browserName }) => {
  test.skip(browserName !== 'chromium', 'Measures an isolated persistent Chrome install')
  const { createServer, get } = await import('node:http')
  const { promise: release, resolve: resume } = Promise.withResolvers<void>()
  const counts = new Map<string, number>()
  const totals = new Map<string, number>()
  const server = createServer((req, res) => {
    const url = new URL(req.url!, baseURL)
    const path = url.pathname
    counts.set(path, (counts.get(path) ?? 0) + 1)
    if (path === '/index.html') {
      res.writeHead(307, { location: '/' }).end()
      return
    }
    const upstream = get(url, { headers: req.headers }, async response => {
      res.writeHead(response.statusCode!, response.headers)
      const large = /\/(vfs-image\..+\.tar\.gz|unkernel\..+\.wasm|alpine-core\..+\.erofs)$/.test(path)
      let first = true
      for await (const bytes of response) {
        if (res.destroyed) break
        if (first && large) {
          totals.set(path, Number(response.headers['content-length']))
          res.write(bytes.subarray(0, 1))
          await release
          res.write(bytes.subarray(1))
        } else if (!res.write(bytes)) {
          await once(res, 'drain')
        }
        first = false
      }
      res.end()
    })
    upstream.on('error', () => res.destroy())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Missing test server port')
    await page.goto(`http://127.0.0.1:${addr.port}/`, { waitUntil: 'commit' })
    const bar = page.locator('#boot-progress progress')
    await expect(bar).toHaveCount(1)
    // Only one byte per transfer can reach the browser until all three are in flight.
    await expect(bar).toHaveJSProperty('value', 3)
    expect(totals.size).toBe(3)
    await expect(bar).toHaveJSProperty('max', [...totals.values()].reduce((sum, size) => sum + size, 0))
    resume()
    await page.locator('[data-composer-input]').waitFor()
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
    const exec = () => page.evaluate(() => (window as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmExec('uname', ['-s']))
    expect((await exec()).stdout.trim()).toBe('Linux')
    for (const [path, count] of counts) {
      if (/\/(unkernel\.|alpine-core\.|vfs-image\.)/.test(path)) expect(count, path).toBe(1)
      expect(path).not.toMatch(/\/(?:fonts|python(?:-packages)?|poppler-utils)\.[a-f0-9]{16}\./)
    }
    await page.evaluate(() => (window as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmStop())
    expect(counts.get('/index.html')).toBe(1)
    const rootRequests = counts.get('/')
    await page.reload()
    await page.locator('[data-composer-input]').waitFor()
    await context.setOffline(true)
    await page.reload()
    await page.locator('[data-composer-input]').waitFor()
    expect((await exec()).stdout.trim()).toBe('Linux')
    expect(counts.get('/')).toBe(rootRequests)
  } finally {
    resume()
    await context.setOffline(false)
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
  }
})
