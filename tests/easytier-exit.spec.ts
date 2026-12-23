import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createServer as createTcpServer, type AddressInfo } from 'node:net'
import { expect, test } from '@playwright/test'
import { openPlugins, toggleMesh } from './plugins.ts'

async function loopbackPort() {
  const socket = createTcpServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address() as AddressInfo
  await new Promise<void>(resolve => socket.close(() => resolve()))
  return port
}

// DSH_EASYTIER_CORE=/path/to/easytier-core npm test -- tests/easytier-exit.spec.ts --project=chrome
test('EasyTier exit carries VM terminal HTTP and DNS (chrome-only)', { tag: '@network' }, async ({ page }, info) => {
  const core = process.env.DSH_EASYTIER_CORE
  test.skip(!core, 'Requires a local EasyTier binary with WebSocket and smoltcp support')
  test.setTimeout(100_000)

  const exit = '10.117.83.1'
  const network = `vm-${crypto.randomUUID()}`
  const secret = crypto.randomUUID()
  const [ws, rpc] = await Promise.all([loopbackPort(), loopbackPort()])
  const endpoint = `ws://127.0.0.1:${ws}`
  // The native no-TUN gateway maps its own virtual address to a loopback service.
  const probe = createServer((_req, res) => res.end('mesh-ok\n'))
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = (probe.address() as AddressInfo).port
  const gateway = spawn(core!, [
    '--listeners', endpoint, '--rpc-portal', `127.0.0.1:${rpc}`,
    '--ipv4', `${exit}/24`, '--enable-exit-node', '--no-tun', '--use-smoltcp',
    '--disable-ipv6', '--disable-p2p', '--disable-upnp', '--stun-servers', '--tcp-stun-servers',
    '--disable-udp-hole-punching', '--disable-sym-hole-punching', '--disable-tcp-hole-punching',
    '--bind-device', 'false', '--file-log-level', 'off',
  ], {
    env: { PATH: process.env.PATH, ET_NETWORK_NAME: network, ET_NETWORK_SECRET: secret, ET_MACHINE_ID: crypto.randomUUID() },
    stdio: 'ignore',
  })
  try {
    await once(gateway, 'spawn')
    await openPlugins(page)
    await toggleMesh(page, 'EasyTier', true)
    expect(gateway.exitCode, 'EasyTier exited before the browser connected').toBeNull()
    await page.getByRole('button', { name: '账号菜单' }).click()
    await page.getByRole('menuitem', { name: '设置', exact: true }).click()
    await page.getByRole('button', { name: '网络', exact: true }).click()
    await page.getByRole('button', { name: '连接 EasyTier' }).click()
    const dialog = page.getByRole('dialog', { name: '连接 EasyTier' })
    await dialog.getByLabel('网络名称').fill(network)
    await dialog.getByLabel('网络密钥').fill(secret)
    await dialog.getByText('EasyTier 高级设置').click()
    await dialog.getByLabel('WebSocket 节点地址').fill(endpoint)
    await dialog.getByLabel('出口节点 IPv4').fill(`10.117.83.252, ${exit}`)
    await dialog.getByRole('button', { name: '连接 EasyTier' }).click()
    await expect(page.getByText(/10\.117\.83\.\d+\/24/)).toBeVisible({ timeout: 30_000 })
    const egress = page.getByRole('region', { name: '公网出口' })
    const tab = egress.getByRole('tab', { name: 'EasyTier' })
    await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    const mesh = page.getByRole('region', { name: '组网' })
    await expect(egress).toContainText('出口可用', { timeout: 20_000 })
    await expect(egress).toContainText(exit)
    await expect(egress).not.toContainText('10.117.83.252')
    await expect(mesh.getByLabel('链路延迟')).toContainText(/[\d.<]+ ms/)
    await expect(egress.getByLabel('出口延迟')).toContainText(/[\d.<]+ ms/)
    await expect(mesh.getByLabel('下行')).toContainText('0 B/s')
    await expect(mesh.getByLabel('上行')).toContainText('0 B/s')
    await egress.getByRole('button', { name: '重新检测' }).click()
    await expect(egress).toContainText('出口可用', { timeout: 20_000 })
    await page.getByRole('dialog', { name: '设置', exact: true }).screenshot({ path: info.outputPath('settings.png'), animations: 'disabled' })
    await page.setViewportSize({ width: 390, height: 780 })
    await expect(egress).toBeVisible()
    await page.getByRole('dialog', { name: '设置', exact: true }).screenshot({ path: info.outputPath('mobile.png'), animations: 'disabled' })
    for (const panel of [mesh, egress]) expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)

    await page.keyboard.press('Escape')
    await page.setViewportSize({ width: 1880, height: 760 })
    await page.getByText('新会话', { exact: true }).first().click()
    await page.getByRole('button', { name: '聊天模式' }).first().click()
    await page.getByText('标准模式', { exact: true }).last().click()
    await page.getByRole('button', { name: '打开右侧边栏' }).click()
    await page.getByRole('button', { name: '新建终端 在会话工作区运行命令' }).click()
    const rows = page.locator('.xterm-rows')
    await rows.getByText(/[#$]/).first().waitFor({ timeout: 25_000 })
    await page.locator('.xterm-helper-textarea').first().focus()
    const metrics = () => page.evaluate(() => (window as any).__DSH_BROWSER__.easytier.getMetrics())
    for (const [label, url] of [
      ['mesh', `http://${exit}:${port}/`],
      ['ip', 'http://1.1.1.1/'],
      ['dns', 'https://example.com/'],
    ]) {
      await page.keyboard.type(`curl -4sS -m 10 -o /dev/null -w '${label}=%{http_code}\\n' ${url}`)
      await page.keyboard.press('Enter')
      await expect(rows).toContainText(new RegExp(`${label}=[0-9]{3}`))
      if (label === 'mesh') expect(await metrics()).toMatchObject({ txBytes: 0, rxBytes: 0 })
    }
    const traffic = await metrics()
    expect(traffic.txBytes).toBeGreaterThan(0)
    expect(traffic.rxBytes).toBeGreaterThan(0)
    await rows.screenshot({ path: info.outputPath('terminal.png') })
    const output = await rows.innerText()
    await info.attach('terminal', { body: output, contentType: 'text/plain' })
    expect(output).toContain('mesh=200')
    expect.soft(output).toMatch(/ip=[23]\d\d/)
    expect(output).toContain('dns=200')
  } finally {
    gateway.kill()
    probe.close()
  }
})
