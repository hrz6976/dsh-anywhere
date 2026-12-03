/**
 * Layer 0.3b E2E verification for the packed `@dsh-browser/linux-runtime` Cordis plugin:
 * - `SandboxedFileSystem` (`ctx.fs`): writeText, editText, patchText (with `@deepseek-ai/dsh-fs-patch`),
 *   stale-version rejection, sandbox denial, directory listing, and a shared filesystem watch
 * - `LinuxSubprocessRuntime` (`ctx.subprocess`): `resolveExecutable`, `terminalEnvironment`,
 *   `spawn` (stdin/stdout/stderr + `terminate()`), and `spawnTerminal` (raw PTY + `resize` + exit)
 * - `LinuxSandboxProvider` (`ctx.sandbox`): fail-closed `SANDBOX_UNAVAILABLE` on stock Alpine (no bwrap)
 *   or full `bwrap` confinement when `bwrap` is installed
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test'

interface RuntimeProbeResult {
  sandboxMode: string | undefined
  w1Op: string
  readFinal: string
  staleCode: string | null
  deniedCode: string | null
  listedNames: string[]
  listedHasVersion: boolean
  watched: boolean
  shPath: string
  termEnv: { platform: string; defaultShell?: string }
  outcome: { exitCode: number | null; signal: string | null }
  outText: string
  errText: string
  sleepKilled: boolean
  ptyExitCode: number | null
  ptyHasMarker: boolean
  sandboxResult: {
    ok: boolean
    argv0?: string
    enforcement?: string
    exitCode?: number | null
    workspaceWriteOk?: boolean
    homeWriteOk?: boolean
    etcReadOnly?: boolean
    optDshReadOnly?: boolean
    dshReadOnly?: boolean
    attachmentsReadOnly?: boolean
  }
  toolsOk: boolean
}

interface RuntimeWindow {
  __DSH_BROWSER__: {
    vmStatus(): Promise<{ support: { ok: boolean; problems: string[] } }>
    vmRuntimeProbe(): Promise<RuntimeProbeResult>
    vmStop(): Promise<{ stopped: boolean }>
  }
}

const test = base.extend<{ context: BrowserContext; page: Page }>({
  context: async ({ browserName, channel, locale, viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, launchOptions }, use) => {
    const profile = mkdtempSync(join(tmpdir(), `dsh-runtime-e2e-${browserName}-`))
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

test('Layer 0.3b: packed @dsh-browser/linux-runtime provides ctx.fs, ctx.subprocess (pipes + PTY), and ctx.sandbox', async ({ page, browserName }) => {
  await page.goto('/')
  await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })

  const status = await page.evaluate(() => (globalThis as unknown as RuntimeWindow).__DSH_BROWSER__.vmStatus())
  test.skip(!status.support.ok, `${browserName} lacks Wasm JSPI support`)

  const res = await page.evaluate(() => (globalThis as unknown as RuntimeWindow).__DSH_BROWSER__.vmRuntimeProbe())

  expect(res.sandboxMode).toBe('workspace-write')
  expect(res.w1Op).toBe('create')
  expect(res.readFinal).toBe('line1\nPATCHED_TWO\nline3\n')
  expect(res.staleCode).toBe('FS_STALE_VERSION')
  expect(res.deniedCode).toBe('FS_SANDBOX_DENIED')
  expect(res.listedNames).toEqual(['app.txt'])
  expect(res.listedHasVersion).toBe(true)
  expect(res.watched).toBe(true)

  expect(res.shPath).toMatch(/\/sh$/)
  expect(res.termEnv.platform).toBe('posix')
  expect(res.outcome).toEqual({ exitCode: 0, signal: null })
  expect(res.outText).toBe('stdin-hello')
  expect(res.errText).toBe('err-line')
  expect(res.sleepKilled).toBe(true)

  expect(res.ptyExitCode).toBe(0)
  expect(res.ptyHasMarker).toBe(true)
  expect(res.sandboxResult).toMatchObject({
    ok: true,
    enforcement: 'full',
    exitCode: 0,
    workspaceWriteOk: true,
    homeWriteOk: true,
    etcReadOnly: true,
    optDshReadOnly: true,
    dshReadOnly: true,
    attachmentsReadOnly: true,
  })
  expect(res.sandboxResult.argv0).toMatch(/bwrap$/)
  expect(res.toolsOk).toBe(true)

  await page.evaluate(() => (globalThis as unknown as RuntimeWindow).__DSH_BROWSER__.vmStop())
})
