/**
 * Layer 0.1 E2E verification for the `unkernel` Linux VM inside `dsh-host`:
 * - HTTP Range (206) serving of `/alpine-core.<hash>.erofs` with the PWA Service Worker active
 * - Single-core UP `unkernel` boot in a nested Worker (`Linux aarch64`)
 * - Canonical shared mounts (`/workspaces` and `/root/.dsh`)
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
    const coreUrl = new URL(manifest.core, `${location.origin}/`).href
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
  await page.reload()
  await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })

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
      'printf "%s\\n%s\\n%s\\n%s\\n" "$(realpath /workspaces/default)" "$(realpath /root/.dsh)" "$(realpath /tmp)" "$(realpath /opt/dsh/config/vfs-manifest.json)"',
    ]))
  expect(realpaths.exitCode).toBe(0)
  expect(realpaths.stdout.trim().split('\n')).toEqual([
    '/workspaces/default',
    '/root/.dsh',
    '/tmp',
    '/opt/dsh/config/vfs-manifest.json',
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
  await page.reload()
  await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })
  const afterReset = await page.evaluate(() =>
    (globalThis as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmExec('sh', [
      '-c',
      'test -e /workspaces/default/persist.txt && echo EXISTS || echo GONE',
    ]))
  expect(afterReset.exitCode).toBe(0)
  expect(afterReset.stdout.trim()).toBe('GONE')

  await page.evaluate(() => (globalThis as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmStop())
})

test('only VFS loads on cold start, Linux downloads on first use and works on offline reload', async ({ page, context, baseURL, browserName }) => {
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
    // Only the VFS should contribute to startup progress.
    await expect(bar).toHaveJSProperty('value', 1)
    expect(totals.size).toBe(1)
    await expect(bar).toHaveJSProperty('max', [...totals.values()].reduce((sum, size) => sum + size, 0))
    resume()
    await page.locator('[data-composer-input]').waitFor()
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
    const exec = () => page.evaluate(() => (window as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmExec('uname', ['-s']))
    expect([...totals.keys()]).toEqual([expect.stringContaining('/vfs-image.')])
    expect((await exec()).stdout.trim()).toBe('Linux')
    expect(totals.size).toBe(3)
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

test('R2 assets load directly from cross-origin distrosBase (0 app-origin hits) and work on offline reload', async ({ page, context, baseURL, browserName }) => {
  test.skip(browserName !== 'chromium', 'Measures an isolated persistent Chrome install')
  const { readFileSync, statSync } = await import('node:fs')
  const { createServer, get } = await import('node:http')
  const r2Keys = new Set(readFileSync(join(process.cwd(), 'dist/.assetsignore'), 'utf8').trim().split('\n'))
  const appRequests: string[] = []
  const cdnCounts = new Map<string, number>()

  let appOrigin = ''
  const cdnServer = createServer((req, res) => {
    const url = new URL(req.url!, baseURL)
    const key = url.pathname.replace(/^\/+/, '')
    cdnCounts.set(key, (cdnCounts.get(key) ?? 0) + 1)
    if (!r2Keys.has(key)) {
      res.writeHead(404).end('not an R2 key')
      return
    }
    const cors = {
      'access-control-allow-origin': appOrigin,
      'access-control-expose-headers': 'Content-Length,Content-Range,Accept-Ranges,ETag,Last-Modified,Content-Type',
      'vary': 'Origin',
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...cors, 'access-control-allow-methods': 'GET, HEAD', 'access-control-allow-headers': 'range' }).end()
      return
    }
    const upstream = get(url, { headers: { ...(req.headers.range ? { range: req.headers.range } : {}) } }, response => {
      res.writeHead(response.statusCode!, { ...response.headers, ...cors })
      response.pipe(res)
    })
    upstream.on('error', () => res.destroy())
  })
  cdnServer.listen(0, '127.0.0.1')
  await once(cdnServer, 'listening')
  const cdnAddr = cdnServer.address()
  if (!cdnAddr || typeof cdnAddr === 'string') throw new Error('Missing CDN test server port')
  const cdnOrigin = `http://127.0.0.1:${cdnAddr.port}`

  const appServer = createServer((req, res) => {
    const url = new URL(req.url!, baseURL)
    const key = url.pathname.replace(/^\/+/, '')
    appRequests.push(url.pathname)
    // Simulate production Workers Static Assets: all R2 keys are excluded (.assetsignore) and never served here.
    if (r2Keys.has(key)) {
      res.writeHead(404).end('R2 asset must be fetched from distrosBase')
      return
    }
    if (url.pathname === '/vm/distro-manifest.json') {
      const upstream = get(url, response => {
        const chunks: Buffer[] = []
        response.on('data', (c: Buffer) => chunks.push(c))
        response.on('end', () => {
          const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
          manifest.distrosBase = cdnOrigin
          const body = JSON.stringify(manifest)
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache', 'content-length': String(Buffer.byteLength(body)) })
          res.end(body)
        })
      })
      upstream.on('error', () => res.destroy())
      return
    }
    const upstream = get(url, { headers: req.headers }, response => {
      res.writeHead(response.statusCode!, response.headers)
      response.pipe(res)
    })
    upstream.on('error', () => res.destroy())
  })
  appServer.listen(0, '127.0.0.1')
  await once(appServer, 'listening')
  const appAddr = appServer.address()
  if (!appAddr || typeof appAddr === 'string') throw new Error('Missing app test server port')
  appOrigin = `http://127.0.0.1:${appAddr.port}`

  try {
    await page.goto(`${appOrigin}/`)
    await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null)

    const exec = () => page.evaluate(() => (window as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmExec('uname', ['-s']))
    expect((await exec()).stdout.trim()).toBe('Linux')

    // Zero R2 keys hit the app origin; vfs-image, alpine-core, and index.json all hit the CDN origin once.
    for (const path of appRequests) {
      expect(r2Keys.has(path.replace(/^\/+/, '')), `app origin served R2 key ${path}`).toBe(false)
    }
    const vfsKey = [...cdnCounts.keys()].find(k => /^vfs-image\.[a-f0-9]{16}\.tar\.gz$/.test(k))
    const alpineKey = [...cdnCounts.keys()].find(k => /^alpine-core\.[a-f0-9]{16}\.erofs$/.test(k))
    const indexKey = [...cdnCounts.keys()].find(k => /^index\.[a-f0-9]{16}\.json$/.test(k))
    expect(vfsKey, 'vfs-image must load from CDN').toBeTruthy()
    expect(alpineKey, 'alpine-core must load from CDN').toBeTruthy()
    expect(indexKey, 'index.json must load from CDN').toBeTruthy()
    expect(cdnCounts.get(vfsKey!)).toBe(1)
    expect(cdnCounts.get(alpineKey!)).toBe(1)
    expect(cdnCounts.get(indexKey!)).toBe(1)

    // Edge.js stays optional at install. Bypass the HTTP cache to exercise the SW's R2 cache.
    const { edge: edgeKey } = JSON.parse(readFileSync(join(process.cwd(), 'dist/vm/distro-manifest.json'), 'utf8'))
    const loadEdge = () => page.evaluate(async url => {
      const response = await fetch(url, { cache: 'no-store' })
      return response.ok ? (await response.arrayBuffer()).byteLength : 0
    }, `${cdnOrigin}/${edgeKey}`)
    expect(cdnCounts.has(edgeKey)).toBe(false)
    expect(appRequests.some(path => path.includes('/wasmer/'))).toBe(false)
    const cached = await page.evaluate(() => (window as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmExec('sh', ['-c', 'dsh-get edge']))
    expect(cached.exitCode, cached.stderr).toBe(0)
    expect(cdnCounts.get(edgeKey)).toBe(1)

    // Online reload + offline reload both succeed using SW + Cache Storage against the cross-origin CDN URLs.
    await page.evaluate(() => (window as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmStop())
    await page.reload()
    await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })
    await context.setOffline(true)
    await page.reload()
    await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })
    expect((await exec()).stdout.trim()).toBe('Linux')
    expect(await loadEdge()).toBe(statSync(join(process.cwd(), 'dist', edgeKey)).size)
    const node = await page.evaluate(() => (window as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmExec('sh', ['-c', 'node -p "6 * 7"']))
    expect(node.stdout.trim(), node.stderr).toBe('42')
    expect(cdnCounts.get(edgeKey)).toBe(1)
    expect(cdnCounts.get(vfsKey!)).toBe(1)
    expect(cdnCounts.get(alpineKey!)).toBe(1)
    expect(cdnCounts.get(indexKey!)).toBe(1)
  } finally {
    await context.setOffline(false)
    appServer.closeAllConnections()
    cdnServer.closeAllConnections()
    await Promise.all([
      new Promise<void>(done => appServer.close(() => done())),
      new Promise<void>(done => cdnServer.close(() => done())),
    ])
  }
})

test('chrome-only idle shutdown waits for detached jobs and preserves session files on restart', async ({ page }) => {
  await page.goto('/')
  await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })
  const host = page.workers().find(worker => new URL(worker.url()).pathname.endsWith('/dsh-browser/worker.js'))!
  await host.evaluate(() => {
    const schedule = globalThis.setTimeout
    globalThis.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) =>
      schedule(callback, delay === 600_000 ? 250 : delay, ...args)) as typeof setTimeout
  })
  const status = () => page.evaluate(async () => (await (globalThis as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmStatus()).running)
  const run = (script: string) => page.evaluate(command =>
    (globalThis as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmExec('sh', ['-ec', command]), script)
  const start = await run('echo kept > "$TMPDIR/idle"; sleep 3 </dev/null >/dev/null 2>&1 &')
  expect(start.exitCode, start.stderr).toBe(0)
  await page.waitForTimeout(1000)
  expect(await status()).toBe(true)
  await expect.poll(status, { timeout: 12_000 }).toBe(false)
  const resumed = await run('cat "$TMPDIR/idle"')
  expect(resumed.exitCode, resumed.stderr).toBe(0)
  expect(resumed.stdout.trim()).toBe('kept')
  await page.evaluate(() => (globalThis as unknown as VmBrowserApiWindow).__DSH_BROWSER__.vmStop())
})
