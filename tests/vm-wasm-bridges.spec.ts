/**
 * Layer 1/2 Browser E2E verification for:
 * 1. Cross-origin isolation and shared memory availability on cold boot.
 * 2. On-demand native Python packages: cold boot + core coding-agent tools (`git`, `rg`, `jq`, `bwrap`)
 *    make zero requests to Python packages and zero requests
 *    to R2 assets or ephemeral sub-Worker bundles.
 * 3. Incremental on-demand Host WASM sub-Workers bridged into the Linux VM via `kwcmd`:
 *    - `ffmpeg` & `ffprobe` (`@ffmpeg/core` ST in `ffmpeg-worker.js`)
 *    - `dsoffice` & `soffice` (`office-worker.js`, including single-threaded LOK WASM `recalculate` when staged)
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test'
import { VM_ASSET_CACHE } from '../src/shared/protocol.ts'

interface BridgeBrowserWindow {
  __DSH_BROWSER__: {
    vmStatus(): Promise<{ support: { ok: boolean; problems: string[] } }>
    vmExec(
      file: string,
      args?: string[],
      opts?: { cwd?: string; env?: Record<string, string>; syncAfter?: boolean },
    ): Promise<{ exitCode: number | null; stdout: string; stderr: string }>
    vmStop(): Promise<{ stopped: boolean }>
    readFile(path: string): Promise<Uint8Array | null>
  }
}

const test = base.extend<{ context: BrowserContext; page: Page }>({
  context: async ({ browserName, channel, locale, viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, launchOptions }, use) => {
    const profile = mkdtempSync(join(tmpdir(), `dsh-bridges-e2e-${browserName}-`))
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

test('chrome-only: install headless Chromium once and drive it from Edge.js, Python and the Playwright CLI inside bwrap', async ({ page }) => {
  test.setTimeout(240_000)
  const downloads: string[] = []
  page.on('request', req => {
    const path = new URL(req.url()).pathname
    if (/\/chromium\.[a-f0-9]{16}\.tar\.gz$/.test(path)) downloads.push(path)
  })
  await page.goto('/')
  await page.locator('[data-composer-input]').waitFor()
  const run = (script: string) => page.evaluate(script =>
    (globalThis as unknown as BridgeBrowserWindow).__DSH_BROWSER__.vmExec(
      'sh', ['-ec', script], { cwd: '/workspaces/default' },
    ), script)
  const signature = (name: string) => page.evaluate(async name => {
    const api = (globalThis as unknown as BridgeBrowserWindow).__DSH_BROWSER__
    const image = await api.readFile('/workspaces/default/' + name)
    return image ? Array.from(image.subarray(0, 8)) : null
  }, name)
  const png = [137, 80, 78, 71, 13, 10, 26, 10]
  const before = await run('dsh-get --list')
  expect(before.stdout).toMatch(/chromium\s+.*\(not installed\)/)
  expect(downloads).toEqual([])
  const sandbox = 'bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc --die-with-parent --tmpfs /tmp --bind "$PWD" "$PWD" --'
  const plain = await run(`${sandbox} node -e 'console.log("playwright") /* require("puppeteer") */'`)
  expect(plain.stdout.trim()).toBe('playwright')
  expect(downloads).toEqual([])
  const first = await run(`${sandbox} python3 -c 'from playwright.sync_api import sync_playwright'`)
  expect(first.exitCode, first.stderr).toBe(0)
  expect(downloads).toHaveLength(1)
  const install = await run('dsh-get chromium')
  expect(install.exitCode, install.stderr).toBe(0)
  expect(install.stderr).toContain('chromium: already installed')
  const scripts = await run(`
    cat > check.sh <<'SH'
set -eu
mkdir -p public
echo '<!doctype html><meta charset=utf-8><button onclick="this.textContent=6*7">点击</button>' >public/index.html
python3 -m http.server 8173 --bind 127.0.0.1 --directory public >server.log 2>&1 &
server=$!
trap 'kill "$server" || true' EXIT
cat >test.mjs <<'JS'
import { chromium } from 'playwright'
if (!process.versions.edge) throw Error('Expected Edge.js')
const browser = await chromium.launch()
const page = await browser.newPage()
await page.goto('http://127.0.0.1:8173')
await page.click('button')
console.log('node', await page.evaluate(() => document.querySelector('button').textContent))
await page.screenshot({path:'edge.png'})
await browser.close()
JS
node test.mjs
python3 - <<'PY'
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_page()
    page.goto("http://127.0.0.1:8173")
    page.click("button")
    print("python", page.evaluate("document.querySelector('button').textContent"))
    page.screenshot(path="python.png")
    browser.close()
PY
playwright-cli run-code 'async page => {
  await page.goto("http://127.0.0.1:8173")
  await page.click("button")
  await page.screenshot({ path: "cli.png" })
  return page.evaluate(() => document.querySelector("button").textContent)
}' --raw
cmp edge.png python.png
cmp edge.png cli.png
test -z "$(find . -name '.browser-*')"
SH
    ${sandbox} sh check.sh
  `)
  expect(scripts.exitCode, scripts.stderr).toBe(0)
  expect(scripts.stdout).toContain('node 42')
  expect(scripts.stdout).toContain('python 42')
  expect(scripts.stdout).toMatch(/^"?42"?$/m)
  for (const path of ['edge.png', 'python.png', 'cli.png']) expect(await signature(path)).toEqual(png)

  const cli = await run(`
    if command -v chromium-node || command -v chromium-python; then exit 1; fi
    for tool in playwright playwright-cli puppeteer; do
      ${sandbox} "$tool" --version
      ${sandbox} "$tool" --help >/dev/null
    done
    if ${sandbox} playwright --unsupported >/dev/null 2>&1; then exit 1; fi
    ${sandbox} node --input-type=module <<'JS'
import { chromium } from 'playwright'
console.log('stdin', chromium.name())
JS
    ${sandbox} playwright screenshot 'data:text/html,ok' screenshot.png
    ${sandbox} puppeteer browsers install chrome-headless-shell
    ${sandbox} puppeteer browsers list
    ${sandbox} puppeteer browsers launch chrome-headless-shell -- --version
    ${sandbox} node -e '
      const puppeteer = require("puppeteer")
      ;(async () => {
        const browser = await puppeteer.launch()
        const page = await browser.newPage()
        console.log("puppeteer", await page.evaluate(() => 6 * 7))
        await browser.close()
      })()'
    ${sandbox} chromium-headless-shell --screenshot=chrome.png 'data:text/html,ok'
    ${sandbox} chromium --version
    node -e 'if (!process.versions.edge) throw Error("Expected Edge.js")'
    test -z "$(find . -name '.browser-*')"
  `)
  expect(cli.exitCode, cli.stderr).toBe(0)
  expect(cli.stdout).toContain('stdin chromium')
  expect(cli.stdout).toContain('puppeteer 42')
  expect(cli.stdout).toContain('/usr/bin/chromium-headless-shell')
  expect(cli.stdout).toMatch(/Chromium \d+\./)
  for (const path of ['screenshot.png', 'chrome.png']) expect(await signature(path)).toEqual(png)
  expect(downloads).toHaveLength(1)
})

test('Layer 1/2: isolated cold boot keeps Python/FFmpeg/Office lazy, and on-demand WASM bridges succeed end-to-end', async ({ page, browserName }) => {
  test.setTimeout(150_000)

  let pythonRequests = 0
  let pythonBytes = 0
  let ffmpegWasmRequests = 0
  let officeWorkerRequests = 0
  const cjkRequests: string[] = []

  page.context().on('response', (res) => {
    const pathname = new URL(res.url()).pathname
    if (/\/fonts\.[a-f0-9]{16}\..+\.(?:otf|ttf)\.gz$/.test(pathname)) cjkRequests.push(pathname)
    if (/\/(?:python(?:-packages)?|poppler-utils)\.[a-f0-9]{16}\.tar\.gz$/.test(pathname)) {
      pythonRequests += 1
      const len = Number(res.headers()['content-length'] ?? 0)
      if (Number.isFinite(len)) pythonBytes += len
    } else if (pathname.includes('/ffmpeg-core.') || pathname.endsWith('/ffmpeg-worker.js')) {
      ffmpegWasmRequests += 1
    } else if (pathname.includes('/libreoffice.') || pathname.endsWith('/office-worker.js')) {
      officeWorkerRequests += 1
    }
  })

  await page.goto('/')
  await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })

  expect(await page.evaluate(() => crossOriginIsolated && typeof SharedArrayBuffer === 'function')).toBe(true)

  const status = await page.evaluate(() => (globalThis as unknown as BridgeBrowserWindow).__DSH_BROWSER__.vmStatus())
  test.skip(!status.support.ok, `${browserName} lacks Wasm JSPI support`)

  // 1. Cold boot + core coding-agent workload (`git`, `rg`, `jq`, `bwrap`) — zero WASM tools loaded!
  const coreRun = await page.evaluate(() =>
    (globalThis as unknown as BridgeBrowserWindow).__DSH_BROWSER__.vmExec('bash', [
      '-ec',
      'git --version >/dev/null && rg --version >/dev/null && jq -n "{ok:1}" >/dev/null && bwrap --version >/dev/null && echo CORE_OK',
    ]),
  )
  expect(coreRun.exitCode, coreRun.stderr).toBe(0)
  expect(coreRun.stdout.trim()).toBe('CORE_OK')

  expect(pythonRequests).toBe(0)
  expect(pythonBytes).toBe(0)
  expect(ffmpegWasmRequests).toBe(0)
  expect(officeWorkerRequests).toBe(0)

  // 2. On-demand FFmpeg + FFprobe via Host Ephemeral WASM Worker (`ffmpeg-worker.js`)
  const ffmpegRun = await page.evaluate(() =>
    (globalThis as unknown as BridgeBrowserWindow).__DSH_BROWSER__.vmExec(
      'bash',
      [
        '-ec',
        `
          ffmpeg -y -f lavfi -i testsrc=duration=1:size=96x64:rate=4 -f lavfi -i sine=frequency=440:duration=1 \
            -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -shortest /workspaces/default/e2e.mp4
          ffprobe -v error -show_entries stream=codec_name -of json /workspaces/default/e2e.mp4
        `,
      ],
      { cwd: '/workspaces/default' },
    ),
  )
  expect(ffmpegRun.exitCode, ffmpegRun.stderr).toBe(0)
  const probeJson = JSON.parse(ffmpegRun.stdout) as { streams: Array<{ codec_name: string }> }
  expect(probeJson.streams.map(s => s.codec_name).sort()).toEqual(['aac', 'h264'])
  expect(ffmpegWasmRequests).toBeGreaterThan(0)
  expect(officeWorkerRequests).toBe(0)

  // 3. On-demand Python (`python-docx`, `openpyxl`) + `dsoffice` (`convert` & `recalculate` when WASM staged)
  const officeRun = await page.evaluate(() =>
    (globalThis as unknown as BridgeBrowserWindow).__DSH_BROWSER__.vmExec(
      'bash',
      [
        '-ec',
        `
          python3 -c '
from docx import Document
import openpyxl

d = Document()
d.add_paragraph("Browser E2E Office Bridge Verified")
d.save("/workspaces/default/e2e.docx")

wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Sheet1"
ws["A1"] = 19
ws["A2"] = 23
ws["A3"] = "=SUM(A1:A2)"
wb.save("/workspaces/default/e2e.xlsx")
'
          dsoffice convert --input /workspaces/default/e2e.docx --output /workspaces/default/e2e.pdf
          pdftotext /workspaces/default/e2e.pdf -
          if dsoffice capabilities --json | jq -e '.recalculation.available == true' >/dev/null; then
            dsoffice recalculate --input /workspaces/default/e2e.xlsx --output /workspaces/default/e2e-eval.xlsx >/dev/null
            python3 -c '
import openpyxl
wb = openpyxl.load_workbook("/workspaces/default/e2e-eval.xlsx", data_only=True)
print("E2E_RECALC", wb["Sheet1"]["A3"].value)
'
          fi
        `,
      ],
      { cwd: '/workspaces/default' },
    ),
  )
  expect(officeRun.exitCode, officeRun.stderr).toBe(0)
  expect(officeRun.stdout).toContain('Browser E2E Office Bridge Verified')
  if (officeRun.stdout.includes('E2E_RECALC')) {
    expect(officeRun.stdout).toContain('E2E_RECALC 42')
  }
  expect(officeWorkerRequests).toBeGreaterThan(0)
  expect(cjkRequests).toEqual([])
  expect(pythonRequests).toBe(3)

  const cached = await page.evaluate(async name => {
    const keys = await (await caches.open(name)).keys()
    return keys.map(key => new URL(key.url).pathname).filter(path => path.includes('/libreoffice.'))
  }, VM_ASSET_CACHE)
  expect(cached).toHaveLength(4)
  expect(cached).toContainEqual(expect.stringMatching(/\.metadata\.json$/))

  if (browserName === 'chromium') {
    await page.context().setOffline(true)
    const offline = await page.evaluate(() =>
      (globalThis as unknown as BridgeBrowserWindow).__DSH_BROWSER__.vmExec('bash', ['-ec', `
        dsoffice capabilities --json | jq -e '.recalculation.available == true'
        dsoffice recalculate --input /workspaces/default/e2e.xlsx --output /workspaces/default/offline.xlsx
        test -s /workspaces/default/offline.xlsx
      `]),
    )
    expect(offline.exitCode, offline.stderr).toBe(0)
  }

  await page.evaluate(() => (globalThis as unknown as BridgeBrowserWindow).__DSH_BROWSER__.vmStop())
})
