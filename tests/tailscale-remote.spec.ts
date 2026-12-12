import { connect } from 'node:net'
import { expect, test } from '@playwright/test'
import { startMockRemoteHost, startLoopbackWispServer } from './ssh-fixture.ts'

test.describe('Browser Host and SSH workspaces (chrome-only)', () => {
  test('saved meshes start by default, manual stop survives reload and reconnect restores startup', async ({ page }) => {
    await page.goto('/')
    const ready = () => page.waitForFunction(() => '__DSH_BROWSER__' in window)
    await ready()
    // Client scripts can run while the browser is still reading IndexedDB.
    await page.waitForFunction(() => '__ModuleLoader__' in window)
    const workers: string[] = []
    page.on('worker', worker => workers.push(new URL(worker.url()).pathname))
    // Count node creation without contacting Tailscale's control plane.
    await page.route('**/tailscale-worker.js*', route => route.fulfill({ contentType: 'text/javascript', body: 'self.onmessage = () => {}' }))
    await page.evaluate(async () => {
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
    const reload = async () => { workers.length = 0; await page.reload(); await ready() }
    const running = () => page.evaluate(async () => {
      const api = (window as unknown as { __DSH_BROWSER__: { easytier: { getStatus(): Promise<{ running: boolean }> } } }).__DSH_BROWSER__
      return (await api.easytier.getStatus()).running
    })
    await reload()
    await expect.poll(running).toBe(true)
    expect(workers).toContain('/dsh-browser/tailscale-worker.js')
    await page.evaluate(async () => {
      const api = (window as unknown as { __DSH_BROWSER__: { easytier: { stop(): Promise<unknown> } } }).__DSH_BROWSER__
      await api.easytier.stop()
      localStorage.setItem('dsh-browser:tailscale-enabled', '0')
    })
    await reload()
    expect(await running()).toBe(false)
    expect(await page.evaluate(async () => {
      const api = (window as unknown as { __DSH_BROWSER__: { easytier: { getStatus(): Promise<{ config: { networkName?: string } }> } } }).__DSH_BROWSER__
      return (await api.easytier.getStatus()).config.networkName
    })).toBe('saved')
    expect(workers.filter(w => /tailscale|easytier/.test(w))).toEqual([])
    await page.evaluate(async () => {
      const api = (window as unknown as { __DSH_BROWSER__: { easytier: { start(): Promise<unknown> } } }).__DSH_BROWSER__
      await api.easytier.start()
    })
    await reload()
    await expect.poll(running).toBe(true)
    expect(workers).not.toContain('/dsh-browser/tailscale-worker.js')
    await page.evaluate(async () => {
      const api = (window as unknown as { __DSH_BROWSER__: {
        meshStartup: { set(mesh: string, on: boolean): void }
        easytier: { start(): Promise<unknown>; stop(): Promise<unknown> }
      } }).__DSH_BROWSER__
      api.meshStartup.set('easytier', false)
      await api.easytier.stop()
      await api.easytier.start()
    })
    expect(await running()).toBe(true)
    await reload()
    expect(await running()).toBe(false)
    expect(workers.filter(w => /tailscale|easytier/.test(w))).toEqual([])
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
          tailscale: { getStatus(): Promise<{ phase: string; ipnState: string }> }
        }
      }).__DSH_BROWSER__

      const status = await api.tailscale.getStatus()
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
      return { status, list }
    })

    expect(saved.status.phase).toBe('idle')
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
      await page.goto('/')
      await page.waitForFunction(() => '__ModuleLoader__' in window)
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
            bind(session: string, id: string): Promise<unknown>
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
        await ssh.bind('test-session', 'plain')
        const listing = await ssh.run('test-session', 'ls -A')
        const before = (await ssh.list())[0]!
        await ssh.save({ ...before, host: 'changed.invalid' })
        const rejected = await ssh.run('test-session', 'pwd').then(() => false, () => true)
        return { cwd, listing: listing.stdout, rejected, fingerprint: before.hostKeyFingerprint }
      }, { port: target.info.sshPort, url: relay.url })
      const modal = page.locator('#dsh-remote-host-modal')
      await Promise.race([modal.waitFor(), result])
      await expect(modal).toContainText(target.info.fingerprint)
      await modal.getByRole('button', { name: /Trust and continue|信任并继续/ }).click()
      expect(await result).toEqual({ cwd: '/srv/demo project', listing: 'demo.txt\n', rejected: true, fingerprint: target.info.fingerprint })
      expect(optional).toEqual([])
    } finally {
      target.close()
      await relay.close()
    }
  })

  test('toggles Settings → DSH Anywhere sandbox off/on and switches the internet egress cleanly', async ({ page }) => {
    await page.addLocatorHandler(page.getByRole('dialog', { name: '预览版说明' }), async (dialog) => {
      await dialog.getByRole('button', { name: '继续' }).click()
    })
    await page.goto('/')
    await page.getByRole('button', { name: '继续' }).click({ timeout: 20_000 }).catch(() => {})
    const addKey = page.getByRole('button', { name: '添加 API Key' })
    if (await addKey.waitFor({ timeout: 10_000 }).then(() => true, () => false)) {
      await addKey.click()
      await page.getByPlaceholder('输入 API 密钥').fill('sk-test-0000000000000000')
      await page.getByRole('button', { name: '保存并继续' }).click()
    }
    await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })

    // Open Settings → DSH Anywhere. Nothing DSH Anywhere-specific stays on General.
    await page.getByText('更多').last().click()
    await page.getByText('设置', { exact: true }).click()
    await expect(page.getByRole('heading', { name: '通用设置' })).toBeVisible()
    for (const name of ['远程主机', 'Linux 沙箱', '公网出口', '组网']) {
      await expect(page.getByRole('region', { name })).toHaveCount(0)
    }
    await expect(page.getByText('上传工作区', { exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'DSH Anywhere' }).click()
    await expect(page.getByRole('heading', { name: 'DSH Anywhere' })).toBeVisible()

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
    await expect(egress.getByText('当前经 Wisp 代理（默认节点）。')).toBeVisible()
    await expect(egress.getByText('Wisp 代理服务器', { exact: true })).toBeVisible()
    await expect(egress.getByText(/不提供出口时也经由它/)).toHaveCount(0)
    for (const name of ['Tailscale', 'EasyTier']) {
      const auto = meshes.getByRole('switch', { name: name + ' 自动连接' })
      await expect(auto).toBeChecked()
      await auto.click()
      await expect(auto).not.toBeChecked()
    }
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
    await connect.getByLabel('WebSocket 节点地址').fill('wss://relay.example.org/')
    await expect(connect.getByRole('button', { name: '连接 EasyTier' })).toBeEnabled()
    await expect(connect.getByText('WebSocket 节点地址', { exact: false })).toBeVisible()
    await expect.poll(() => connect.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await connect.getByRole('button', { name: '取消' }).click()

    // EasyTier selected but not connected: the UI must report the outage.
    await egress.getByRole('tab', { name: 'EasyTier' }).click()
    await expect.poll(backend).toBe('easytier')
    await expect(egress.getByText(/EasyTier 未连接，需要代理的请求将失败/)).toBeVisible()
    await expect(egress.getByText('Wisp 代理服务器', { exact: true })).toBeVisible()

    await expect(egress.getByRole('tab', { name: '自定义' })).toBeHidden()

    // Tailscale selected but not connected: an Exit Node row points at Private networks.
    await egress.getByRole('tab', { name: 'Tailscale' }).click()
    await expect.poll(backend).toBe('tailscale')
    await expect(egress.getByText(/Tailscale 未连接，需要代理的请求将失败/)).toBeVisible()
    await expect(egress.getByText('Exit Node', { exact: true })).toBeVisible()
    await expect(egress.getByText('在下方「组网」中连接 Tailscale 后选择。')).toBeVisible()

    await egress.getByRole('tab', { name: 'Wisp 代理' }).click()
    await expect.poll(backend).toBe('wisp')
    await expect(egress.getByText('Exit Node', { exact: true })).toHaveCount(0)

    // 2. Sandbox switch: turning it off persists and blocks vmExec with an actionable message.
    const sandboxRegion = page.getByRole('region', { name: 'Linux 沙箱' })
    const sandboxSwitch = sandboxRegion.getByRole('switch')
    await expect(sandboxSwitch).toBeChecked()
    await sandboxSwitch.click()
    await expect(sandboxSwitch).not.toBeChecked()
    await expect(sandboxRegion).toContainText('SSH 终端')

    const execErr = await page.evaluate(async () => {
      const api = (window as unknown as {
        __DSH_BROWSER__: { vmExec(cmd: string, args?: string[]): Promise<unknown> }
      }).__DSH_BROWSER__
      try {
        await api.vmExec('echo', ['hi'])
        return null
      } catch (err) {
        return err instanceof Error ? err.message : String(err)
      }
    })
    expect(execErr).toMatch(/Linux sandbox is off/i)

    // Persists across reload, then restore back to enabled.
    await page.reload()
    await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })
    const afterReload = await page.evaluate(async () => {
      const api = (window as unknown as {
        __DSH_BROWSER__: {
          getPreferences(): Promise<{ sandbox: boolean }>
          setPreferences(p: { sandbox: boolean }): Promise<{ sandbox: boolean }>
        }
      }).__DSH_BROWSER__
      const before = (await api.getPreferences()).sandbox
      const after = (await api.setPreferences({ sandbox: true })).sandbox
      return { before, after }
    })
    expect(afterReload).toEqual({ before: false, after: true })
  })

  test('starts and stops EasyTier WASM worker lazily and shows unsupported state without JSPI', async ({ page }) => {
    const requestedUrls: string[] = []
    page.on('request', (req) => { requestedUrls.push(req.url()) })

    await page.goto('/')
    await page.waitForFunction(() => '__ModuleLoader__' in window)

    // EasyTier WASM must not be fetched eagerly on page load.
    expect(requestedUrls.some(u => u.includes('easytier'))).toBe(false)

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
