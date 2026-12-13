import { expect, test, type Page, type Locator } from '@playwright/test'
import { startLoopbackWispServer, startMockRemoteHost } from './ssh-fixture.ts'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true })

async function start(page: Page) {
  await page.goto('/')
  const preview = button(page, '继续')
  const add = page.getByRole('button', { name: '添加 API Key' })
  await preview.or(add).first().waitFor()
  if (await preview.isVisible()) await preview.click()
  await add.click()
  await page.getByPlaceholder('输入 API 密钥').fill('sk-test-0000000000000000')
  await button(page, '保存并继续').click()
  await page.locator('[data-composer-input]').waitFor()
}

async function settings(page: Page) {
  await start(page)
  await page.getByText('更多').last().click()
  await page.getByText('设置', { exact: true }).click()
  await button(page, 'DSH Anywhere').click()
  await expect(page.getByText('远程连接', { exact: true })).toHaveCount(0)
  return page.getByRole('region', { name: '远程主机' })
}

async function fillHost(form: Locator, port: number, name = 'Dev') {
  await form.getByLabel('名称').fill(name)
  await form.getByLabel('主机地址').fill('127.0.0.1')
  await form.getByLabel('端口').fill(String(port))
  await form.getByLabel('用户名').fill('alice')
  await form.getByLabel('认证方式').selectOption('password')
  await form.getByLabel('密码', { exact: true }).fill('e2e-ssh-password')
  await form.getByLabel('远程目录').fill('/srv/demo project')
}

test.describe('SSH UX (chrome-only)', () => {
  test('host editor validates input, retains secrets across edits and confirms deletion', async ({ page }) => {
    const hosts = await settings(page)
    await page.setViewportSize({ width: 390, height: 620 })
    await button(hosts, '添加主机').click()
    const form = dialog(page, '添加远程主机')
    await expect(form.getByLabel('端口')).toHaveValue('22')
    await fillHost(form, 22)
    const save = button(form, '保存主机')
    for (const value of ['22x', '0', '65536']) {
      await form.getByLabel('端口').fill(value)
      await expect(save).toBeDisabled()
      await expect(form).toContainText('65535')
    }
    await form.getByLabel('端口').fill('22')
    await form.getByLabel('远程目录').fill('relative')
    await expect(save).toBeDisabled()
    await form.getByLabel('远程目录').fill('~/work')
    await form.getByLabel('在此浏览器中记住凭据').check()
    await save.click()
    await expect(hosts).toContainText('~/work')
    await button(hosts, '编辑').click()
    const edit = dialog(page, '编辑远程主机')
    const remember = edit.getByLabel('在此浏览器中记住凭据')
    await expect(remember).toBeChecked()
    await expect(edit.getByLabel('密码', { exact: true })).toHaveValue('')
    await edit.getByLabel('用户名').fill('bob')
    await expect(button(edit, '保存主机')).toBeDisabled()
    await edit.getByLabel('用户名').fill('alice')
    await remember.uncheck()
    await button(edit, '保存主机').click()
    await button(hosts, '编辑').click()
    await expect(remember).not.toBeChecked()
    await expect(button(edit, '保存主机')).toBeEnabled()
    await button(edit, '取消').click()
    await button(hosts, '删除').click()
    const confirm = dialog(page, '删除远程主机？')
    await expect(confirm).toContainText('alice@127.0.0.1')
    await button(confirm, '取消').click()
    await button(hosts, '删除').click()
    await button(confirm, '删除').click()
    await expect(hosts).toContainText('尚未保存')
  })

  test('connection feedback and cancellation stay on the selected host', async ({ page }) => {
    const remote = await startMockRemoteHost()
    const relay = await startLoopbackWispServer()
    try {
      const hosts = await settings(page)
      await page.evaluate(async url => {
        const api = (window as unknown as { __DSH_BROWSER__: { setPreferences(p: { wispUrl: string }): Promise<unknown> } }).__DSH_BROWSER__
        await api.setPreferences({ wispUrl: url })
      }, relay.url)
      for (const name of ['One', 'Two']) {
        await button(hosts, '添加主机').click()
        const form = dialog(page, '添加远程主机')
        await fillHost(form, remote.info.sshPort, name)
        await button(form, '保存主机').click()
        await expect(form).toBeHidden()
      }
      const first = hosts.getByRole('group', { name: 'One' })
      const second = hosts.getByRole('group', { name: 'Two' })
      await page.setViewportSize({ width: 390, height: 620 })
      await button(first, '测试 SSH').click()
      const card = page.locator('#dsh-remote-host-modal > div')
      await expect.poll(() => card.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      await expect(page.locator('#dsh-remote-host-modal')).toContainText(remote.info.fingerprint)
      await expect(button(first, '取消')).toHaveCount(1)
      await expect(button(second, '测试 SSH')).toHaveCount(1)
      await page.getByRole('button', { name: '信任并继续' }).click()
      await expect(first.getByRole('status')).toContainText('连接成功')
      await expect(second.getByRole('status')).toHaveCount(0)
      await page.setViewportSize({ width: 390, height: 760 })
      await expect.poll(() => first.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    } finally {
      remote.close()
      await relay.close()
    }
  })

  test('workspace host is independent of preset, supports inline setup and preserves drafts', async ({ page }) => {
    const remote = await startMockRemoteHost()
    const relay = await startLoopbackWispServer()
    try {
      await start(page)
      await page.evaluate(async url => {
        const api = (window as unknown as { __DSH_BROWSER__: { setPreferences(p: { wispUrl: string }): Promise<unknown> } }).__DSH_BROWSER__
        await api.setPreferences({ wispUrl: url })
      }, relay.url)
      await expect(button(page, '工作区主机 · 本地 VM')).toHaveCount(0)
      await page.getByRole('button', { name: '聊天模式' }).first().click()
      await expect(page.getByText('SSH Agent', { exact: true })).toHaveCount(0)
      await page.getByText('标准模式', { exact: true }).last().click()
      const input = page.locator('[data-composer-input]')
      await input.fill('keep this draft')
      await button(page, '工作区主机 · 本地 VM').click()
      const picker = dialog(page, '选择工作区目录')
      await picker.getByLabel('选择主机').selectOption('add')
      const form = dialog(page, '添加远程主机')
      await fillHost(form, remote.info.sshPort, 'Project A')
      await button(form, '保存主机').click()
      await button(page, '信任并继续').click()
      await expect(picker.getByText('src', { exact: true })).toBeVisible()
      await button(picker, '打开').click()
      const chip = button(page, '工作区主机 · Project A')
      await expect(chip).toBeVisible()
      await expect(input).toContainText('keep this draft')
      await page.getByRole('button', { name: '标准模式' }).first().click()
      await page.getByText('极简模式', { exact: true }).last().click()
      await expect(chip).toBeVisible()
      await chip.click()
      await expect(picker.getByText('src', { exact: true })).toBeVisible()
      await picker.getByLabel('选择主机').selectOption('')
      await button(dialog(page, '下载本地 VM？'), '取消').click()
      await expect(picker.getByLabel('选择主机').locator('option:checked')).toHaveText('Project A')
      await button(picker, '取消').click()
      await expect(chip).toBeVisible()
      await expect(input).toContainText('keep this draft')
      await page.getByRole('button', { name: '极简模式' }).first().click()
      await page.getByText('聊天模式', { exact: true }).last().click()
      await expect(chip).toHaveCount(0)
      await expect(input).toContainText('keep this draft')
    } finally {
      remote.close()
      await relay.close()
    }
  })
})
