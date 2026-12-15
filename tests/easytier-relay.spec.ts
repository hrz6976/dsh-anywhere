import { expect, test, type Page } from '@playwright/test'
import { openPlugins, toggleMesh } from './network-plugins.ts'
import type { EasyTierNodeConfig, EasyTierStatus } from '../src/worker/easytier/protocol.ts'

interface TestWindow extends Window {
  __DSH_BROWSER__: {
    easytier: {
      start(config: EasyTierNodeConfig): Promise<EasyTierStatus>
      getStatus(): Promise<EasyTierStatus>
    }
    vmExec(cmd: string, args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }>
  }
}

async function address(page: Page): Promise<string> {
  let ip = ''
  await expect.poll(async () => {
    ip = await page.evaluate(async () => {
      const status = await (window as unknown as TestWindow).__DSH_BROWSER__.easytier.getStatus()
      return status.peerCount && status.ipv4 ? status.ipv4.split('/')[0] : ''
    })
    return ip
  }, { timeout: 30_000 }).not.toBe('')
  return ip
}

function run(page: Page, ...args: string[]) {
  return page.evaluate(([file, ...args]) => (window as unknown as TestWindow).__DSH_BROWSER__.vmExec(file, args), args)
}

// Opt in because this checks the deployed relay, using a fresh network and isolated profiles.
test('EasyTier DHCP and bidirectional VM traffic over the shared relay (chrome-only)', { tag: '@network' }, async ({ browser, page, baseURL }) => {
  test.skip(process.env.DSH_TEST_EASYTIER !== '1', 'Set DSH_TEST_EASYTIER=1 to exercise the live relay')
  test.setTimeout(120_000)
  const peer = await browser.newPage({ baseURL, locale: 'zh-CN' })
  const networkName = `test-${crypto.randomUUID()}`
  const networkSecret = crypto.randomUUID()
  try {
    await Promise.all([page, peer].map(async p => {
      await openPlugins(p)
      await toggleMesh(p, 'EasyTier', true)
    }))
    // One VM exists before joining. The other boots after the lease is acquired.
    expect((await run(page, 'echo', 'ready')).exitCode).toBe(0)
    const join = async (p: Page) => {
      await p.evaluate(async config => {
        await (window as unknown as TestWindow).__DSH_BROWSER__.easytier.start(config)
      }, { networkName, networkSecret })
      return await address(p)
    }
    const first = await join(page)
    const second = await join(peer)
    expect(second).not.toBe(first)
    for (const [from, to] of [[peer, first], [page, second]] as const) {
      await expect.poll(async () => (await run(from, 'ping', '-c', '1', '-W', '2', to)).exitCode,
        { timeout: 20_000 }).toBe(0)
    }

    // Bind inside the VM and wait for real TCP and UDP echo replies.
    const server = run(page, 'python3', '-u', '-c', `
import socket
with socket.socket() as t, socket.socket(type=socket.SOCK_DGRAM) as u:
    t.bind(('', 8101))
    u.bind(('', 8102))
    t.listen()
    t.settimeout(15)
    u.settimeout(15)
    with t.accept()[0] as c:
        c.settimeout(5)
        c.sendall(c.recv(32))
    data, addr = u.recvfrom(32)
    u.sendto(data, addr)
`)
    const client = await run(peer, 'python3', '-c', `
import socket, sys, time
for i in range(30):
    try:
        c = socket.create_connection((sys.argv[1], 8101), 2)
        break
    except ConnectionRefusedError:
        time.sleep(0.3)
with c:
    c.sendall(b'tcp')
    assert c.recv(32) == b'tcp'
with socket.socket(type=socket.SOCK_DGRAM) as u:
    u.settimeout(5)
    u.sendto(b'udp', (sys.argv[1], 8102))
    assert u.recv(32) == b'udp'
`, first)
    const result = await server
    expect(client.exitCode, client.stderr).toBe(0)
    expect(result.exitCode, result.stderr).toBe(0)

    // Reattach the saved network to the same VM without entering the network secret again.
    await toggleMesh(peer, 'EasyTier', false)
    expect((await run(peer, 'ping', '-c', '1', '-W', '1', first)).exitCode).not.toBe(0)
    await toggleMesh(peer, 'EasyTier', true)
    await address(peer)
    await expect.poll(async () => (await run(peer, 'ping', '-c', '1', '-W', '2', first)).exitCode,
      { timeout: 20_000 }).toBe(0)
  } finally {
    await peer.close()
  }
})
