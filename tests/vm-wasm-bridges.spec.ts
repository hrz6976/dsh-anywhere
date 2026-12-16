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
