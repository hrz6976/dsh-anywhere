import { expect } from '@playwright/test'
import { test } from './browser-fixture.ts'

test('JSPI guidance stays closed after a successful recheck and reload', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgentData', { value: { brands: [{ brand: 'Chromium', version: '126' }] } })
    if (!sessionStorage.getItem('restarted')) {
      Reflect.deleteProperty(WebAssembly, 'promising')
      WebAssembly.validate = () => false
    }
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async (address: string) => sessionStorage.setItem('copied', address),
    } })
  })
  await page.goto('/')
  const dialog = page.getByRole('dialog', { name: '浏览器过旧' })
  await expect(dialog).toContainText('Chromium 126')
  await expect(dialog).toContainText('Enabled')
  await expect(dialog).toContainText('Relaunch')
  await expect(dialog.getByRole('button', { name: '仅聊天' })).toBeVisible()
  await expect(dialog).toContainText('exnref（可选）')
  await expect(dialog).toContainText('Experimental WebAssembly')
  await dialog.getByRole('button', { name: '复制 exnref 地址' }).click()
  expect(await page.evaluate(() => sessionStorage.getItem('copied'))).toBe('chrome://flags/#enable-experimental-webassembly-features')
  await dialog.getByRole('button', { name: '复制 JSPI 地址' }).click()
  expect(await page.evaluate(() => sessionStorage.getItem('copied'))).toBe('chrome://flags/#enable-experimental-webassembly-jspi')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeVisible()
  await expect(page.locator('[data-composer-input]')).toHaveCount(0)
  expect(await page.evaluate(() => '__DSH_BROWSER__' in window)).toBe(false)
  expect(page.workers()).toHaveLength(0)

  await page.evaluate(() => sessionStorage.setItem('restarted', '1'))
  await dialog.getByRole('button', { name: '重新检测' }).click()
  await expect(page.locator('[data-composer-input]')).toBeVisible()
  await expect(dialog).toHaveCount(0)
  await page.reload()
  await expect(page.locator('[data-composer-input]')).toBeVisible()
  await expect(page.locator('#browser-compatibility')).toHaveCount(0)
})

test('missing exnref alone offers a dismissible hint without blocking the sandbox', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgentData', { value: { brands: [{ brand: 'Chromium', version: '126' }] } })
    WebAssembly.validate = () => false
  })
  await page.goto('/')
  const hint = page.locator('#exnref-hint')
  await expect(hint).toContainText('exnref')
  await expect(page.locator('[data-composer-input]')).toBeVisible()
  await expect(page.locator('#browser-compatibility')).toHaveCount(0)
  await hint.getByRole('button', { name: '不再提示' }).click()
  await expect(hint).toHaveCount(0)
  await page.reload()
  await expect(page.locator('[data-composer-input]')).toBeVisible()
  await expect(hint).toHaveCount(0)
})

test('JSPI guidance omits the experimental features option when exnref works', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgentData', { value: { brands: [{ brand: 'Chromium', version: '126' }] } })
    Reflect.deleteProperty(WebAssembly, 'promising')
    WebAssembly.validate = () => true
  })
  await page.goto('/')
  const dialog = page.getByRole('dialog', { name: '浏览器过旧' })
  await expect(dialog).toContainText('JSPI')
  await expect(dialog).not.toContainText('exnref')
  await expect(dialog.locator('code')).toHaveCount(1)
})

test('older Chromium can stream chat replies but gets upgrade advice instead of a JSPI flag', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgentData', { value: undefined })
    Object.defineProperty(navigator, 'userAgent', { value: 'Chrome/116.0.0.0' })
    Reflect.deleteProperty(WebAssembly, 'Suspending')
    Reflect.deleteProperty(URL, 'canParse')
    Reflect.deleteProperty(ReadableStream.prototype, 'values')
    Reflect.deleteProperty(ReadableStream.prototype, Symbol.asyncIterator)
  })
  await page.goto('/')
  const dialog = page.getByRole('dialog', { name: '浏览器过旧' })
  await expect(dialog).toContainText('Chromium 116')
  await expect(dialog).toContainText('137')
  await expect(dialog).not.toContainText('://flags')
  await expect(dialog.getByRole('button', { name: '仅聊天' })).toBeVisible()
  expect(page.workers()).toHaveLength(0)
  expect(await page.evaluate(async () => {
    const body = new Response('chat').body!.pipeThrough(new TextDecoderStream())
    let text = ''
    for await (const chunk of body) text += chunk
    return [URL.canParse('/messages', location.href), text, body.locked]
  })).toEqual([true, 'chat', false])
})

test('a browser without AbortSignal.any cannot start chat', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgentData', { value: { brands: [{ brand: 'Chromium', version: '114' }] } })
    Reflect.deleteProperty(WebAssembly, 'promising')
    Reflect.deleteProperty(AbortSignal, 'any')
  })
  await page.goto('/')
  const dialog = page.getByRole('dialog', { name: '浏览器过旧' })
  await expect(dialog).toContainText('Chromium 114')
  await expect(dialog.getByRole('button', { name: '仅聊天' })).toHaveCount(0)
  expect(page.workers()).toHaveLength(0)
})

test('the chat choice cannot bypass missing browser storage', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('dsh-browser:chat-only', '1')
    Object.defineProperty(navigator, 'storage', { value: undefined })
  })
  await page.goto('/')
  const dialog = page.getByRole('dialog', { name: '无法使用浏览器存储' })
  await expect(dialog).toContainText('OPFS')
  await expect(dialog.getByRole('button', { name: '仅聊天' })).toHaveCount(0)
  expect(page.workers()).toHaveLength(0)
})

test('Edge exposes the full flags address even without clipboard access', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgentData', { value: undefined })
    Object.defineProperty(navigator, 'userAgent', { value: 'Chrome/136.0.0.0 Edg/136.0.0.0' })
    Object.defineProperty(navigator, 'clipboard', { value: undefined })
    Reflect.deleteProperty(WebAssembly, 'Suspending')
    WebAssembly.validate = () => false
  })
  await page.goto('/')
  const dialog = page.getByRole('dialog', { name: '浏览器过旧' })
  await dialog.getByRole('button', { name: '复制 exnref 地址' }).click()
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('edge://flags/#enable-experimental-webassembly-features')
  await dialog.getByRole('button', { name: '复制 JSPI 地址' }).click()
  await expect(dialog.getByText('请手动复制')).toHaveCount(2)
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('edge://flags/#enable-experimental-webassembly-jspi')
})

test('a broken JSPI implementation fails the suspend/resume probe', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(WebAssembly, 'promising', { value: () => async () => 0 })
  })
  await page.goto('/')
  await expect(page.getByRole('dialog', { name: '浏览器不兼容' })).toBeVisible()
  expect(page.workers()).toHaveLength(0)
})
