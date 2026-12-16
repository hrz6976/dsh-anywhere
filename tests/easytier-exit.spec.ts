import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createServer as createTcpServer, type AddressInfo } from 'node:net'
import { expect, test } from '@playwright/test'
import { openPlugins, toggleMesh } from './network-plugins.ts'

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
    await page.getByText('设置', { exact: true }).click()
    await page.getByRole('button', { name: '网络', exact: true }).click()
    await page.getByRole('button', { name: '连接 EasyTier' }).click()
    const dialog = page.getByRole('dialog', { name: '连接 EasyTier' })
    await dialog.getByLabel('网络名称').fill(network)
    await dialog.getByLabel('网络密钥').fill(secret)
    await dialog.getByText('EasyTier 高级设置').click()
    await dialog.getByLabel('WebSocket 节点地址').fill(endpoint)
    await dialog.getByLabel('出口节点 IPv4').fill(exit)
    await dialog.getByRole('button', { name: '连接 EasyTier' }).click()
    await expect(page.getByText(/中继已连接 · 虚拟 IPv4/)).toBeVisible({ timeout: 30_000 })
    const egress = page.getByRole('region', { name: '公网出口' })
    const tab = egress.getByRole('tab', { name: 'EasyTier' })
    await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expect(egress).toContainText(`沙箱经 EasyTier 出口节点 ${exit}`)
    await page.getByRole('dialog').screenshot({ path: info.outputPath('settings.png'), animations: 'disabled' })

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
    for (const [label, url] of [
      ['mesh', `http://${exit}:${port}/`],
      ['ip', 'http://1.1.1.1/'],
      ['dns', 'https://example.com/'],
    ]) {
      await page.keyboard.type(`curl -4sS -m 10 -o /dev/null -w '${label}=%{http_code}\\n' ${url}`)
      await page.keyboard.press('Enter')
      await expect(rows).toContainText(new RegExp(`${label}=[0-9]{3}`))
    }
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
