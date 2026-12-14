import { test } from './browser-fixture.ts'
import { expect, type Locator, type Page } from '@playwright/test'
import encodeQR from 'qr'

const token = 'a'.repeat(43)
const host = 'https://lab.example/dsh/'
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const manager = (page: Page) => page.getByRole('dialog', { name: 'DSH 实例', exact: true })
async function mockClipboard(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async (value: string) => { sessionStorage.setItem('copied', value) },
    } })
  })
}

async function onboarding(page: Page) {
  await page.goto('/')
  const preview = button(page, '继续')
  const add = button(page, '添加 API Key')
  await preview.or(add).first().waitFor()
  if (await preview.isVisible()) await preview.click()
  await add.waitFor()
}

async function openTab(page: Page, action: Locator, url: string) {
  const popup = page.context().waitForEvent('page')
  await action.click()
  const target = await popup
  await expect(target).toHaveURL(url)
  expect(await target.evaluate(() => [window.opener === null, document.referrer])).toEqual([true, ''])
  await target.close()
}

test.beforeEach(async ({ context }) => {
  await context.route('https://lab.example/**', route => route.fulfill({ contentType: 'text/html', body: 'dsh web' }))
})

test('connects before local sign-in, then revisits only the clean address', async ({ page }) => {
  await onboarding(page)
  await button(page, '连接 DSH 实例').click()
  const dialog = manager(page)
  const address = dialog.getByLabel('实例地址或登录链接')
  const connect = button(dialog, '连接')
  await address.fill('javascript:alert(1)')
  await expect(connect).toBeDisabled()
  const login = host + '?token=' + token
  await address.fill(login)
  await expect(address).toHaveValue(host)
  await expect(dialog).toContainText('登录链接已识别')
  await expect(dialog).toContainText('地址栏')
  await dialog.getByLabel('实例名称').fill('Lab')
  await openTab(page, connect, login)
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(token)
  await page.reload()
  await button(page, '连接 DSH 实例').click()
  await expect(dialog).toContainText('Lab')
  await expect(dialog).toContainText('地址栏')
  await openTab(page, button(dialog, '打开'), host)
  await button(dialog, '添加实例').click()
  await address.fill(login)
  await address.fill(host + 'other/')
  await expect(dialog).not.toContainText('登录链接已识别')
  await address.fill(host.slice(0, -1))
  await openTab(page, button(dialog, '连接'), host)
  await expect(button(dialog, '打开')).toHaveCount(1)
  await expect(dialog).toContainText('Lab')
  await button(dialog, '编辑').click()
  await dialog.getByLabel('实例名称').fill('Work')
  await button(dialog, '保存').click()
  await expect(dialog).toContainText('Work')
  await button(dialog, '移除').click()
  await expect(dialog).toContainText('不会退出')
  await button(dialog, '确认移除').click()
  await expect(address).toHaveValue('')
  await expect(dialog).not.toContainText('Work')
})

test('previews a QR image locally, requires a click and can open without saving', async ({ page }) => {
  await onboarding(page)
  await button(page, '连接 DSH 实例').click()
  const dialog = manager(page)
  await expect(dialog.locator('#dsh-scan-instance')).toHaveCount(0)
  const qr = host + '?login=qr#' + token
  const image = (text: string) => ({
    name: 'invite.gif', mimeType: 'image/gif', buffer: Buffer.from(encodeQR(text, 'gif', { scale: 5 })),
  })
  const picker = dialog.locator('input[type=file]')
  await picker.setInputFiles(image('https://unrelated.example/'))
  await expect(dialog.getByRole('alert')).toContainText('二维码')
  await picker.setInputFiles(image(qr))
  await expect(dialog.getByLabel('实例地址或登录链接')).toHaveValue(host)
  await expect(dialog).toContainText('一次性二维码')
  expect(page.context().pages()).toHaveLength(1)
  await dialog.getByLabel('在此浏览器中保存实例').uncheck()
  await openTab(page, button(dialog, '连接'), qr)
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('lab.example')
  await button(page, '连接 DSH 实例').click()
  await expect(dialog.getByLabel('实例地址或登录链接')).toHaveValue('')
})

test('cross-site login via the address bar copies credentials only on explicit request', async ({ page, context }) => {
  await mockClipboard(page)
  await onboarding(page)
  await button(page, '连接 DSH 实例').click()
  const dialog = manager(page)
  const login = host + '?login=qr#' + token
  await dialog.getByLabel('实例地址或登录链接').fill(login)
  await expect(dialog).toContainText('403')
  expect(await page.evaluate(() => sessionStorage.getItem('copied'))).toBeNull()
  await button(dialog, '复制登录链接').click()
  await expect(dialog).toContainText('已复制')
  expect(await page.evaluate(() => sessionStorage.getItem('copied'))).toBe(login)
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(token)
  expect(context.pages()).toHaveLength(1)
  await button(dialog, '复制地址').click()
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('copied'))).toBe(host)
})

test('sidebar and Hosts share one manager separate from SSH (chrome-only)', async ({ page }) => {
  await mockClipboard(page)
  await onboarding(page)
  await button(page, '添加 API Key').click()
  await page.getByPlaceholder('输入 API 密钥').fill('sk-test-0000000000000000')
  await button(page, '保存并继续').click()
  await page.locator('[data-composer-input]').waitFor()
  await button(page, 'DSH 实例').click()
  const dialog = manager(page)
  const login = host + '?token=' + token
  await dialog.getByLabel('实例地址或登录链接').fill(login)
  await openTab(page, button(dialog, '连接'), login)
  await button(dialog, '复制地址').click()
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('copied'))).toBe(host)
  await button(dialog, '关闭').click()
  await page.getByText('更多').last().click()
  await page.getByText('设置', { exact: true }).click()
  await button(page, '主机').click()
  await expect(page.getByRole('region', { name: '远程主机' })).not.toContainText('lab.example')
  await button(page, '管理实例').click()
  await expect(dialog).toContainText(host)
})
