import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, type Locator, type Page } from '@playwright/test'
import { test } from './browser-fixture.ts'

const harness = resolve('vendor/deepseek-harness')
const cli = join(harness, 'apps/cli/lib/bin.js')
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })

// The server's launch URL signs in as the owner. Keep it out of test artifacts.
test.use({ trace: 'off', screenshot: 'off' })
test('built dsh web accepts pairing, a saved address and a sign-in link (chrome-only)', async ({ page, browser }) => {
  test.skip(!existsSync(cli), 'Dist-only runners have no compiled Harness CLI')
  const owner = await browser.newPage({ locale: 'zh-CN' })
  const home = mkdtempSync(join(tmpdir(), 'dsh-instance-'))
  const server = spawn(process.execPath, [cli, 'web', '--patch', join(harness, 'apps/web/tests/pin-browse-picker.overlay.yml'),
    '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    cwd: home,
    timeout: 60_000,
    env: {
      PATH: process.env.PATH, HOME: home, DSH_HOME: join(home, '.dsh'), DSH_AGENTS_HOME: join(home, '.agents'),
      DSH_TELEMETRY_DISABLED: '1', DEEPSEEK_API_KEY: 'keyless-test', DEEPSEEK_BASE_URL: 'http://127.0.0.1:1/anthropic',
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  const exited = once(server, 'exit')
  try {
    let login = ''
    for await (const line of createInterface({ input: server.stdout })) {
      if (line.startsWith('dsh web: ')) {
        login = line.slice('dsh web: '.length)
        break
      }
    }
    if (!login) throw new Error('dsh web exited before publishing its login URL')
    const address = new URL('/', login).href
    const onboarded = owner.waitForRequest('**/api/llm/listConfigurableProviders')
    await owner.goto(login)
    await button(owner, '继续').click()
    await onboarded
    await button(owner, '账号菜单').click()
    await owner.getByRole('menuitem', { name: '设置', exact: true }).click()
    await button(owner, '远程连接').click()
    const requests = owner.getByRole('region', { name: '配对申请', exact: true })

    await page.goto('/')
    await button(page, '继续').click()
    await button(page, '连接 DSH 实例').click()
    const dialog = page.getByRole('dialog', { name: 'DSH 实例', exact: true })
    const input = dialog.getByLabel('实例地址或登录链接')
    const launch = async (action: string) => {
      const popup = page.context().waitForEvent('page')
      await button(dialog, action).click()
      return popup
    }
    await input.fill(address)
    const applicant = await launch('连接')
    await applicant.locator('#auth-pair-request').click()
    const code = applicant.locator('#auth-pair-code')
    await code.waitFor()
    await expect(requests.getByText(await code.innerText(), { exact: true })).toBeVisible()
    await button(requests, '批准').click()
    await applicant.waitForFunction(() => '__DSH_BOOT__' in window)
    await applicant.close()
    const reopened = await launch('打开')
    await reopened.waitForFunction(() => '__DSH_BOOT__' in window)
    await expect(reopened).toHaveURL(address)
    await reopened.close()

    await page.context().clearCookies()
    await button(dialog, '添加实例').click()
    await input.fill(login)
    await expect(input).toHaveValue(address)
    const signedIn = await launch('连接')
    await signedIn.waitForFunction(() => '__DSH_BOOT__' in window)
    await expect(signedIn).toHaveURL(address)
    expect(await page.evaluate(() => localStorage.getItem('dsh-browser:instances'))).toBe(JSON.stringify([{ address, name: '' }]))
  } finally {
    server.kill()
    await exited
    rmSync(home, { recursive: true, force: true })
    await owner.close()
  }
})
