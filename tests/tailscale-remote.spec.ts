import { connect } from 'node:net'
import { expect, test } from '@playwright/test'
import { openPlugins, toggleMesh } from './network-plugins.ts'
import { ISOLATION_HEADERS } from '../src/edge/worker.js'
import { startMockRemoteHost, startLoopbackWispServer } from './ssh-fixture.ts'

test.describe('Browser Host and SSH workspaces (chrome-only)', () => {
  test('EasyTier is opt-in and disabling it releases the worker but keeps the saved network', async ({ page }) => {
    await openPlugins(page)
    expect(await page.evaluate(() => Boolean((window as any).__DSH_BROWSER__.easytier))).toBe(false)
    await toggleMesh(page, 'EasyTier', true)
    const worker = page.waitForEvent('worker', w => w.url().includes('easytier-worker.js'))
    await page.evaluate(async () => {
      const api = (window as any).__DSH_BROWSER__.easytier
      ;(window as any).oldNode = api
      await api.start({ networkName: 'persist', peers: ['ws://127.0.0.1:1/'], ipv4: '10.42.0.1/24' })
    })
    const started = await worker
    const closed = new Promise<void>(resolve => started.once('close', () => resolve()))
    await toggleMesh(page, 'EasyTier', false)
    await closed
    const offline = await page.evaluate(async () => {
      const hosts = (window as any).__DSH_BROWSER__.remoteHosts
      await hosts.save({ id: 'offline', label: 'peer', host: '10.42.0.2', port: 22,
        username: 'alice', transport: 'auto', authMethod: 'password' })
      return hosts.check('offline').catch(String)
    })
    expect(offline).toContain('EasyTier route unavailable')
    expect(await page.evaluate(() => (window as any).oldNode.start().then(() => false, () => true))).toBe(true)
    await openPlugins(page)
    expect(page.workers().some(w => w.url().includes('easytier-worker.js'))).toBe(false)
    await toggleMesh(page, 'EasyTier', true)
    await expect.poll(() => page.evaluate(async () => {
      const status = await (window as any).__DSH_BROWSER__.easytier.getStatus()
      return status.running && status.config.networkName
    })).toBe('persist')
  })

  test('network settings only offer Wisp with both plugins disabled', async ({ page }) => {
    await openPlugins(page)
    expect(await page.evaluate(() => Boolean((window as any).__DSH_BROWSER__.tailscale))).toBe(false)
    const panel = page.locator('[data-plugin-panel]')
    for (const name of ['Tailscale', 'EasyTier']) {
      const toggle = panel.getByRole('switch', { name: '启用 ' + name, exact: true })
      await expect(toggle).toHaveAttribute('aria-checked', 'false')
      await expect(panel.getByRole('listitem').filter({ has: page.getByRole('switch', { name: '启用 ' + name }) })).toContainText('实验性')
    }
    await page.getByRole('button', { name: '账号菜单' }).click()
    await page.getByText('设置', { exact: true }).click()
    await page.getByRole('button', { name: '网络', exact: true }).click()
    await expect(page.getByText('Wisp 代理服务器', { exact: true })).toBeVisible()
    await expect(page.getByRole('region', { name: '组网' })).toHaveCount(0)
    await expect(page.getByRole('region', { name: '公网出口' })).not.toContainText(/EasyTier|Tailscale/)
    await page.getByRole('button', { name: '主机', exact: true }).click()
    await page.getByRole('button', { name: '添加主机', exact: true }).click()
    await expect(page.getByLabel('连接网络').locator('option')).toHaveCount(1)
  })

  test('unloading Tailscale releases WASM and leaves a selected exit offline until changed', async ({ page }) => {
    await openPlugins(page)
    await toggleMesh(page, 'Tailscale', true)
    expect(page.workers().some(w => /tailscale-worker/.test(w.url()))).toBe(false)
    const started = page.waitForEvent('worker', w => w.url().includes('tailscale-worker.js'))
    const phase = await page.evaluate(async () => {
      const api = (window as any).__DSH_BROWSER__
      await api.setPreferences({ networkBackend: 'tailscale' })
      // Start the real node with a loopback control URL. No sign-in or tailnet is needed.
      return (await api.tailscale.start({ controlURL: 'http://127.0.0.1:1' })).phase
    })
    expect(phase).toBe('running')
    const worker = await started
    const closed = new Promise<void>(resolve => worker.once('close', () => resolve()))
    await toggleMesh(page, 'Tailscale', false)
    await closed
    const backend = () => page.evaluate(async () => (await (window as any).__DSH_BROWSER__.getPreferences()).networkBackend)
    expect(await backend()).toBe('tailscale')
    await page.getByRole('button', { name: '账号菜单' }).click()
    await page.getByText('设置', { exact: true }).click()
    await page.getByRole('button', { name: '网络', exact: true }).click()
    await expect(page.getByText(/Tailscale 插件已停用/)).toBeVisible()
    await page.getByRole('button', { name: '改用 Wisp 代理' }).click()
    await expect.poll(backend).toBe('wisp')
  })

  test('enabled meshes restore saved nodes, manual stop survives reload and reconnect restores startup', async ({ page }) => {
    await openPlugins(page)
    await toggleMesh(page, 'EasyTier', true)
    const ready = () => page.waitForFunction(() => {
      const api = (window as any).__DSH_BROWSER__
      return Boolean(api?.easytier && api?.tailscale)
    })
    const workers: string[] = []
    page.on('worker', worker => workers.push(new URL(worker.url()).pathname))
    // Count node creation without contacting Tailscale's control plane.
    await page.route('**/tailscale-worker.js*', route => route.fulfill({ headers: ISOLATION_HEADERS, contentType: 'text/javascript', body: `
      self.onmessage = ({ data: { port } }) => {
        port.onmessage = ({ data }) => port.postMessage({ kind: 'res', id: data.id, ok: true, result: { ok: true } })
      }
    ` }))
    await page.evaluate(async () => {
      // Removed switches must not silently suppress a saved node.
      for (const name of ['tailscale', 'easytier']) localStorage.setItem('dsh-browser:' + name + '-enabled', 'disabled')
      const api = (window as unknown as { __DSH_BROWSER__: { easytier: { setConfig(cfg: object): Promise<unknown> } } }).__DSH_BROWSER__
      await api.easytier.setConfig({ networkName: 'saved', peers: ['ws://127.0.0.1:1/'], ipv4: '10.144.144.10/24' })
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('dsh-browser-tailscale-v1', 1)
        request.onupgradeneeded = () => {
          request.result.createObjectStore('config', { keyPath: 'key' })
          request.result.createObjectStore('ipn_state', { keyPath: 'key' })
        }
        request.onsuccess = () => {
          const tx = request.result.transaction('ipn_state', 'readwrite')
          tx.objectStore('ipn_state').put({ key: 'test', value: 'saved' })
          tx.oncomplete = () => { request.result.close(); resolve() }
          tx.onabort = () => reject(tx.error)
        }
        request.onerror = () => reject(request.error)
      })
    })
    // A saved identity is inert until the user enables the bundle. Unloading it never logs out.
    await openPlugins(page)
    expect(workers).not.toContain('/dsh-browser/tailscale-worker.js')
    const started = page.waitForEvent('worker', worker => worker.url().includes('tailscale-worker.js'))
    await toggleMesh(page, 'Tailscale', true)
    const worker = await started
    const closed = new Promise<void>(resolve => worker.once('close', () => resolve()))
    await toggleMesh(page, 'Tailscale', false)
    await closed
    expect(await page.evaluate(() => Boolean((window as any).__DSH_BROWSER__.easytier))).toBe(true)
    await toggleMesh(page, 'Tailscale', true)
    await expect.poll(() => workers.filter(w => w.includes('tailscale-worker.js')).length).toBe(2)
    const reload = async () => { workers.length = 0; await page.reload(); await ready() }
    const running = () => page.evaluate(async () => {
      const api = (window as unknown as { __DSH_BROWSER__: { easytier: { getStatus(): Promise<{ running: boolean }> } } }).__DSH_BROWSER__
      return (await api.easytier.getStatus()).running
    })
    await reload()
    await expect.poll(running).toBe(true)
    await expect.poll(() => workers).toContain('/dsh-browser/tailscale-worker.js')
    await page.evaluate(async () => {
      const api = (window as unknown as { __DSH_BROWSER__: {
        easytier: { stop(): Promise<unknown> }
        tailscale: { logout(): Promise<unknown> }
      } }).__DSH_BROWSER__
      await api.easytier.stop()
      await api.tailscale.logout()
    })
    await reload()
    expect(await running()).toBe(false)
    expect(await page.evaluate(async () => {
      const api = (window as unknown as { __DSH_BROWSER__: { easytier: { getStatus(): Promise<{ config: { networkName?: string } }> } } }).__DSH_BROWSER__
      return (await api.easytier.getStatus()).config.networkName
    })).toBe('saved')
    expect(workers.filter(w => /tailscale|easytier/.test(w))).toEqual([])
    await page.evaluate(async () => {
      const api = (window as unknown as { __DSH_BROWSER__: {
        easytier: { start(): Promise<unknown> }
        tailscale: { start(): Promise<unknown> }
      } }).__DSH_BROWSER__
      await api.easytier.start()
      await api.tailscale.start()
    })
    await reload()
    await expect.poll(running).toBe(true)
    await expect.poll(() => workers).toContain('/dsh-browser/tailscale-worker.js')
  })

  test('ignores old remote pins and stores SSH hosts without booting optional runtimes', async ({ page }) => {
    const requestedUrls: string[] = []
    page.on('request', (req) => { requestedUrls.push(req.url()) })

    await page.goto('/')
    await page.waitForFunction(() => '__ModuleLoader__' in window)

    const saved = await page.evaluate(async () => {
      const api = (window as unknown as {
        __DSH_BROWSER__: {
          remoteHosts: {
            save(h: Record<string, unknown>): Promise<Record<string, unknown>>
            list(): Promise<Record<string, unknown>[]>
          }
          tailscale?: unknown
        }
      }).__DSH_BROWSER__

      const enabled = Boolean(api.tailscale)
      await api.remoteHosts.save({
        id: 'e2e-wisp-box',
        label: 'E2E Wisp Box',
        transport: 'auto',
        host: 'ssh.example.com',
        port: 22,
        username: 'alice',
        authMethod: 'password',
      })
      const list = await api.remoteHosts.list()
      return { enabled, list }
    })

    expect(saved.enabled).toBe(false)
    expect(saved.list.some(h => h.id === 'e2e-wisp-box')).toBe(true)
    // Saving and listing remote hosts must NOT spawn tailscale-worker.js.
    expect(requestedUrls.some(u => u.includes('/dsh-browser/tailscale-worker.js'))).toBe(false)

    await page.evaluate(() => localStorage.setItem('dsh-browser:active-host', 'remote:missing-host'))
    await page.reload()
    await page.waitForFunction(() => '__ModuleLoader__' in window)
    expect(await page.evaluate(() => 'switchHost' in (window as any).__DSH_BROWSER__)).toBe(false)
    expect(requestedUrls.filter(u => /remote-worker|unkernel|alpine-core|tailscale-worker/.test(u))).toEqual([])
  })

  test('closing the SSH fixture releases its loopback port', async () => {
    const fixture = await startMockRemoteHost()
    const listening = () => new Promise<boolean>(resolve => {
      const socket = connect(fixture.info.sshPort, '127.0.0.1')
      socket.once('connect', () => { socket.destroy(); resolve(true) })
      socket.once('error', () => resolve(false))
    })
    try { expect(await listening()).toBe(true) } finally { fixture.close() }
    await expect.poll(listening, { timeout: 3000 }).toBe(false)
  })

  test('SSH never sends offline private or ambiguous destinations to the public relay', async ({ page }) => {
    const relay = await startLoopbackWispServer()
    const workers: string[] = []
    page.on('worker', worker => workers.push(worker.url()))
    try {
      await openPlugins(page)
      await toggleMesh(page, 'EasyTier', true)
      const failures = await page.evaluate(async wispUrl => {
        const api = (window as unknown as { __DSH_BROWSER__: {
          setPreferences(prefs: { wispUrl: string }): Promise<unknown>
          easytier: { setConfig(config: { ipv4: string }): Promise<unknown> }
          remoteHosts: {
            save(host: import('../src/remote/types.ts').RemoteHostConfig): Promise<unknown>
            check(id: string): Promise<string>
          }
        } }).__DSH_BROWSER__
        await api.setPreferences({ wispUrl })
        const check = async (host: string) => {
          await api.remoteHosts.save({ id: 'offline', label: host, host, username: 'alice', port: 22,
            transport: 'auto', authMethod: 'password' })
          return api.remoteHosts.check('offline').catch(err => String(err))
        }
        await api.easytier.setConfig({ ipv4: '10.42.0.5/24' })
        const easy = await check('10.42.0.7')
        const tail = await check('demo.example.ts.net')
        await api.easytier.setConfig({ ipv4: '100.64.1.1/24' })
        return [easy, tail, await check('100.64.1.7')]
      }, relay.url)
      expect(failures[0]).toContain('EasyTier route unavailable')
      expect(failures[1]).toContain('Tailscale route unavailable')
      expect(failures[2]).toContain('Ambiguous SSH destination')
      expect(relay.connections).toBe(0)
      expect(workers.filter(url => /remote-worker|unkernel-worker|tailscale-worker/.test(url))).toEqual([])
    } finally {
      await relay.close()
    }
  })

  test('checks a plain SSH directory, pins the key and never starts Linux', async ({ page }) => {
    const target = await startMockRemoteHost()
    const relay = await startLoopbackWispServer()
    const optional: string[] = []
    page.on('request', r => {
      if (/unkernel|alpine-core|tailscale-worker|easytier-worker/.test(r.url())) optional.push(r.url())
    })
    try {
      await page.goto('/')
      await page.waitForFunction(() => '__ModuleLoader__' in window)
      const result = page.evaluate(async ({ port, url }) => {
        const api = (window as unknown as { __DSH_BROWSER__: {
          setPreferences(patch: { wispUrl: string }): Promise<unknown>
          remoteHosts: {
            save(host: Record<string, unknown>): Promise<unknown>
            setSecret(id: string, secret: { password: string }): Promise<unknown>
            check(id: string): Promise<string>
            workspace(id: string, cwd: string): Promise<string>
            directory(id: string, cwd?: string): Promise<{ path: string; entries: { name: string; path: string }[] }>
            run(session: string, command: string): Promise<{ stdout: string }>
            list(): Promise<{ hostKeyFingerprint: string }[]>
          }
        } }).__DSH_BROWSER__
        await api.setPreferences({ wispUrl: url })
        const ssh = api.remoteHosts
        await ssh.save({ id: 'plain', label: 'Plain SSH', transport: 'auto', host: '127.0.0.1', port,
          username: 'alice', authMethod: 'password', workingDirectory: '/srv/demo project' })
        await ssh.setSecret('plain', { password: 'e2e-ssh-password' })
        const cwd = await ssh.check('plain')
        const folder = await ssh.directory('plain')
        const root = await ssh.workspace('plain', folder.path)
        const sub = await ssh.workspace('plain', folder.entries[0]!.path)
        const same = await ssh.workspace('plain', cwd)
        const nested = await ssh.run(sub, 'pwd -P')
        const listing = await ssh.run(root, 'ls -A')
        const before = (await ssh.list())[0]!
        await ssh.save({ ...before, host: 'changed.invalid' })
        const rejected = await ssh.run(root, 'pwd').then(() => false, () => true)
        return { cwd, nested: nested.stdout.trim(), paths: folder.entries.map(d => d.name), distinct: sub !== root && root === same, listing: listing.stdout, rejected, fingerprint: before.hostKeyFingerprint }
      }, { port: target.info.sshPort, url: relay.url })
      const modal = page.locator('#dsh-remote-host-modal')
      await Promise.race([modal.waitFor(), result])
      await expect(modal).toContainText(target.info.fingerprint)
      await modal.getByRole('button', { name: /Trust and continue|信任并继续/ }).click()
      expect(await result).toEqual({ cwd: '/srv/demo project', nested: '/srv/demo project/src', paths: ['src'], distinct: true, listing: 'demo.txt\n', rejected: true, fingerprint: target.info.fingerprint })
      expect(optional).toEqual([])
    } finally {
      target.close()
      await relay.close()
    }
  })

  test('Tailscale distinguishes offline, unknown and unavailable exits in the live netmap', async ({ page }) => {
    await openPlugins(page)
    await toggleMesh(page, 'Tailscale', true)
    await page.evaluate(async () => {
      const api = (window as any).__DSH_BROWSER__
      await api.setPreferences({ networkBackend: 'tailscale' })
      const status = {
        phase: 'running', ipnState: 'Running', config: { exitNodeId: 'sg' },
        netMap: {
          self: { addresses: ['100.64.0.2'] },
          peers: [{ id: 'sg', name: 'sg', addresses: ['100.64.0.1'], online: true, exitNodeOption: true }],
        },
      }
      api.tailscale.getStatus = async () => status
      api.tailscale.onEvent = (listener: (evt: unknown) => void) => {
        ;(window as any).updateExit = (patch: object) => {
          Object.assign(status.netMap.peers[0], { online: undefined }, patch)
          listener({ event: 'status', status: structuredClone(status) })
        }
        return () => {}
      }
    })
    await page.getByRole('button', { name: '账号菜单' }).click()
    await page.getByText('设置', { exact: true }).click()
    await page.getByRole('button', { name: '网络', exact: true }).click()
    const egress = page.getByRole('region', { name: '公网出口' })
    const meshes = page.getByRole('region', { name: '组网' })
    await expect(meshes).toContainText('1 台在线')
    await expect(egress).toContainText('出口在线')
    await page.evaluate(() => (window as any).updateExit({ online: false }))
    await expect(egress).toContainText('出口离线')
    await expect(egress.getByRole('combobox')).toHaveValue('sg')
    await expect(meshes).toContainText('0 台在线')
    await page.evaluate(() => (window as any).updateExit({}))
    await expect(egress).toContainText('状态未知')
    await expect(meshes).not.toContainText('0 台在线')
    await page.evaluate(() => (window as any).updateExit({ online: true, exitNodeOption: false }))
    await expect(egress).toContainText('出口不可用')
  })

  test('shows on-demand Linux status and switches the internet egress cleanly', async ({ page }) => {
    await openPlugins(page)
    await toggleMesh(page, 'EasyTier', true)

    await toggleMesh(page, 'Tailscale', true)
    // Network and host controls have separate settings pages.
    await page.getByRole('button', { name: '账号菜单' }).click()
    await page.getByText('设置', { exact: true }).click()
    await expect(page.getByRole('heading', { name: '通用设置' })).toBeVisible()
    for (const name of ['远程主机', 'Linux 沙箱', '公网出口', '组网']) {
      await expect(page.getByRole('region', { name })).toHaveCount(0)
    }
    await expect(page.getByText('上传工作区', { exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: '网络', exact: true }).click()
    await expect(page.getByRole('heading', { name: '网络', exact: true })).toBeVisible()

    const backend = () => page.evaluate(async () => {
      const api = (window as unknown as {
        __DSH_BROWSER__: { getPreferences(): Promise<{ networkBackend: string }> }
      }).__DSH_BROWSER__
      return (await api.getPreferences()).networkBackend
    })

    await page.setViewportSize({ width: 390, height: 760 })
    // The default exit is Wisp. Inactive server controls stay collapsed.
    const egress = page.getByRole('region', { name: '公网出口' })
    const meshes = page.getByRole('region', { name: '组网' })
    await expect(egress.getByRole('tab', { name: 'Wisp 代理' })).toHaveAttribute('aria-selected', 'true')
    await expect(egress.getByRole('tab', { name: '默认' })).toHaveAttribute('aria-selected', 'true')
    await expect(egress.getByText('Wisp 代理服务器', { exact: true })).toBeVisible()
    await expect(egress.getByText(/不提供出口时也经由它/)).toHaveCount(0)
    await expect(meshes.getByRole('switch')).toHaveCount(0)
    await expect(meshes.getByText(/自动连接/)).toHaveCount(0)
    // Both mesh connections are always reachable, independent of the egress choice.
    await expect(meshes.getByRole('button', { name: '连接 Tailscale' })).toBeVisible()
    await expect(meshes.getByRole('button', { name: '连接 EasyTier' })).toBeVisible()

    await expect(meshes.getByLabel('预授权密钥')).toBeHidden()
    await meshes.getByText('Tailscale 高级设置').click()
    await expect(meshes.getByLabel('预授权密钥')).toBeVisible()
    await expect(meshes.getByLabel('网络名称')).toBeHidden()
    await meshes.getByRole('button', { name: '连接 EasyTier' }).click()
    const connect = page.getByRole('dialog', { name: '连接 EasyTier' })
    await expect(connect.getByRole('button', { name: '连接 EasyTier' })).toBeDisabled()
    await connect.getByLabel('网络名称').fill('test')
    await expect(connect.getByRole('button', { name: '连接 EasyTier' })).toBeDisabled()
    await connect.getByLabel('网络密钥').fill('test-secret')
    await expect(connect.getByRole('button', { name: '连接 EasyTier' })).toBeEnabled()
    await expect(connect.getByText('wss://web.dpsk.dev/_relay/easytier')).toBeVisible()
    await expect(connect.getByLabel('WebSocket 节点地址')).toBeHidden()
    await connect.getByText('EasyTier 高级设置').click()
    await connect.getByLabel('WebSocket 节点地址').fill('ws://127.0.0.1:11011/')
    await expect(connect.getByRole('button', { name: '连接 EasyTier' })).toBeEnabled()
    await expect(connect.getByText('WebSocket 节点地址', { exact: false })).toBeVisible()
    await expect.poll(() => connect.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await connect.getByRole('button', { name: '取消' }).click()

    // EasyTier selected but not connected: the UI must report the outage.
    await egress.getByRole('tab', { name: 'EasyTier' }).click()
    await expect.poll(backend).toBe('easytier')
    await expect(egress.getByText(/EasyTier 未连接/)).toBeVisible()
    await expect(egress.getByText('Wisp 代理服务器', { exact: true })).toBeHidden()

    await expect(egress.getByRole('tab', { name: '自定义' })).toBeHidden()

    // A single actionable status replaces the controls for the previous exit.
    await egress.getByRole('tab', { name: 'Tailscale' }).click()
    await expect.poll(backend).toBe('tailscale')
    await expect(egress.getByText(/Tailscale 未连接/)).toBeVisible()
    await expect(egress.getByText(/EasyTier 未连接/)).toBeHidden()
    expect(await egress.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)

    await egress.getByRole('tab', { name: 'Wisp 代理' }).click()
    await expect.poll(backend).toBe('wisp')
    await expect(egress.getByText('Exit Node', { exact: true })).toHaveCount(0)

    await page.getByRole('button', { name: '主机', exact: true }).click()
    const linux = page.getByRole('region', { name: 'Linux 沙箱' })
    await expect(linux).toContainText('按需下载')
    await expect(linux.getByRole('switch')).toHaveCount(0)
    const result = await page.evaluate(async () => {
      const api = (window as unknown as { __DSH_BROWSER__: {
        vmStatus(): Promise<{ running: boolean }>
        vmExec(cmd: string, args: string[]): Promise<{ stdout: string }>
      } }).__DSH_BROWSER__
      const before = await api.vmStatus()
      const { stdout } = await api.vmExec('echo', ['hi'])
      return { before: before.running, stdout, after: (await api.vmStatus()).running }
    })
    expect(result).toEqual({ before: false, stdout: 'hi\n', after: true })
  })

  test('starts and stops EasyTier WASM worker lazily and shows unsupported state without JSPI', async ({ page }) => {
    const requestedUrls: string[] = []
    page.on('request', (req) => { requestedUrls.push(req.url()) })

    await openPlugins(page)
    await toggleMesh(page, 'EasyTier', true)

    // EasyTier WASM must not be fetched eagerly on page load.
    expect(requestedUrls.some(u => /easytier-worker|easytier.*wasm/.test(u))).toBe(false)

    // Boot the real EasyTier WASM worker in Chrome via the page API and stop it cleanly.
    const started = await page.evaluate(async () => {
      const api = (window as unknown as {
        __DSH_BROWSER__: {
          easytier: {
            getStatus(): Promise<{ phase: string; running: boolean }>
            start(cfg: Record<string, unknown>): Promise<{ phase: string; running: boolean; ipv4: string | null }>
            stop(): Promise<{ phase: string; running: boolean }>
          }
        }
      }).__DSH_BROWSER__
      const idle = await api.easytier.getStatus()
      const running = await api.easytier.start({
        networkName: 'e2e-mesh',
        networkSecret: 'e2e-secret',
        peers: ['ws://127.0.0.1:1/'],
        ipv4: '10.144.144.10/24',
        encryption: true,
      })
      const stopped = await api.easytier.stop()
      return { idle, running, stopped }
    })
    expect(started.idle.phase).toBe('idle')
    expect(started.running.phase).toBe('running')
    expect(started.running.running).toBe(true)
    expect(started.running.ipv4).toBe('10.144.144.10/24')
    expect(started.stopped.phase).toBe('idle')
    expect(started.stopped.running).toBe(false)
    expect(requestedUrls.some(u => /easytier\.[a-f0-9]+\.wasm\.gz/.test(u))).toBe(true)

    // Verify unsupported-browser state when WebAssembly JSPI is missing.
    await page.addInitScript(() => {
      try {
        delete (WebAssembly as unknown as Record<string, unknown>).Suspending
        delete (WebAssembly as unknown as Record<string, unknown>).promising
      } catch { /* ignore */ }
    })
    await page.reload()
    await page.waitForFunction(() => Boolean((window as unknown as { __DSH_BROWSER__?: { easytier?: unknown } }).__DSH_BROWSER__?.easytier))
    const unsupported = await page.evaluate(async () => {
      const api = (window as unknown as {
        __DSH_BROWSER__: { easytier: { getStatus(): Promise<{ phase: string; running: boolean; error: string | null }> } }
      }).__DSH_BROWSER__
      return await api.easytier.getStatus()
    })
    expect(unsupported.phase).toBe('unsupported')
    expect(unsupported.running).toBe(false)
    expect(unsupported.error).toMatch(/JSPI/i)
  })
})
