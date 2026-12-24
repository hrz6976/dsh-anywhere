import { expect, type Page } from '@playwright/test'

export async function openPlugins(page: Page) {
  await page.goto('/')
  await page.locator('[data-composer-input]').waitFor()
  await page.addLocatorHandler(page.getByRole('dialog', { name: '预览版说明' }), async dialog => {
    await dialog.getByRole('button', { name: '继续' }).click()
  })
  await page.addLocatorHandler(page.getByRole('dialog', { name: '开始使用' }), async dialog => {
    await dialog.getByRole('button', { name: '添加 API Key' }).click()
    await page.getByPlaceholder('输入 API 密钥').fill('sk-test-0000000000000000')
    await page.getByRole('button', { name: '保存并继续' }).click()
  })
  await page.getByRole('navigation', { name: '全局面板' }).getByRole('button', { name: '插件', exact: true }).click()
  await expect(page.locator('[data-plugin-panel]')).toBeVisible()
}

export async function experimentalPluginToggle(page: Page, name: string) {
  const group = page.locator('[data-mine-group="experimental"]')
  await group.getByRole('button', { name, exact: true }).click()
  return page.getByRole('switch', { name: '启用 ' + name, exact: true })
}

export async function setExperimentalPlugin(page: Page, name: string, enabled: boolean) {
  const toggle = await experimentalPluginToggle(page, name)
  await expect(toggle).toBeChecked({ checked: !enabled })
  await toggle.click()
  await expect(toggle).toBeChecked({ checked: enabled })
}

export async function toggleMesh(page: Page, name: 'EasyTier' | 'Tailscale', enabled: boolean) {
  await setExperimentalPlugin(page, name, enabled)
  await page.waitForFunction(([id, on]) => Boolean((window as any).__DSH_BROWSER__?.[id]) === on, [name.toLowerCase(), enabled] as const)
}
