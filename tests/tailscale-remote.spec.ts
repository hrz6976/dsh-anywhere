import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
// @ts-expect-error untyped wisp-js server entrypoint used for test-only loopback Wisp
import { logging, server as wisp } from '@mercuryworkshop/wisp-js/server'

interface MockRemoteHostInfo {
  readonly sshPort: number
  readonly httpPort: number
  readonly fingerprint: string
  readonly keyType: string
}

async function startMockRemoteHost(): Promise<{ info: MockRemoteHostInfo; close: () => void }> {
  const cwd = resolve(process.cwd(), 'go/remote-core')
  const proc: ChildProcess = spawn('go', ['run', './cmd/mock-remote-host'], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let stderr = ''
  proc.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })

  const info = await new Promise<MockRemoteHostInfo>((resolveInfo, rejectInfo) => {
    let stdout = ''
    const timer = setTimeout(() => {
      proc.kill('SIGTERM')
      rejectInfo(new Error(`Timed out starting mock-remote-host. stderr: ${stderr}`))
    }, 30_000)

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      const nl = stdout.indexOf('\n')
      if (nl >= 0) {
        clearTimeout(timer)
        try {
          resolveInfo(JSON.parse(stdout.slice(0, nl)) as MockRemoteHostInfo)
        } catch (err) {
          rejectInfo(err)
        }
      }
    })
    proc.on('exit', (code) => {
      clearTimeout(timer)
      rejectInfo(new Error(`mock-remote-host exited early (${String(code)}). stderr: ${stderr}`))
    })
  })

  return {
    info,
    close: () => { proc.kill('SIGTERM') },
  }
}

async function startLoopbackWispServer(): Promise<{ url: string; close: () => Promise<void> }> {
  logging.set_level(logging.ERROR)
  Object.assign(wisp.options, {
    allow_private_ips: true,
    allow_loopback_ips: true,
    allow_udp_streams: false,
    allow_tcp_streams: true,
    wisp_version: 1,
  })
  const srv: Server = createServer((_req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain' })
    res.end('Upgrade Required')
  })
  srv.on('upgrade', (req, socket, head) => {
    if (!req.url?.endsWith('/')) req.url = `${(req.url ?? '/').replace(/\/+$/, '')}/`
    wisp.routeRequest(req, socket, head)
  })
  await new Promise<void>((resolveListen) => { srv.listen(0, '127.0.0.1', () => { resolveListen() }) })
  const addr = srv.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    url: `ws://127.0.0.1:${String(port)}/`,
    close: () => new Promise<void>((resolveClose) => {
      srv.closeAllConnections()
      srv.close(() => { resolveClose() })
    }),
  }
}

test.describe('Remote Mode & transport-neutral host store (chrome-only)', () => {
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
  })

  test('stores hosts without spawning Tailscale, skips local VM in Remote Mode, and recovers via ?host=local', async ({ page }) => {
    const requestedUrls: string[] = []
    page.on('request', (req) => { requestedUrls.push(req.url()) })

    await page.goto('/')
    await page.waitForFunction(() => Boolean((window as unknown as { __DSH_BROWSER__?: { hostMode?: string } }).__DSH_BROWSER__?.hostMode === 'local'))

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
        transport: 'wisp',
        host: 'ssh.example.com',
        port: 22,
        username: 'alice',
        authMethod: 'password',
        mode: 'managed',
      })
      const list = await api.remoteHosts.list()
      return { status, list }
    })

    expect(saved.status.phase).toBe('idle')
    expect(saved.list.some(h => h.id === 'e2e-wisp-box')).toBe(true)
    // Saving and listing remote hosts must NOT spawn tailscale-worker.js.
    expect(requestedUrls.some(u => u.includes('/dsh-browser/tailscale-worker.js'))).toBe(false)

    // Switch active host to a missing remote host -> Remote Mode skips worker.js, tailscale-worker.js, and vfs-image.
    await page.evaluate(() => {
      localStorage.setItem('dsh-browser:active-host', 'remote:missing-host')
    })
    // Unload the Local Mode page and its dsh-host Worker before resetting the request log.
    await page.goto('about:blank')
    requestedUrls.length = 0
    await page.goto('/')

    const banner = page.locator('#dsh-remote-host-banner')
    await expect(banner).toBeVisible()
    expect(requestedUrls.some(u => u.includes('/dsh-browser/worker.js'))).toBe(false)
    expect(requestedUrls.some(u => u.includes('/dsh-browser/tailscale-worker.js'))).toBe(false)
    expect(requestedUrls.some(u => u.includes('vfs-image.'))).toBe(false)
    expect(requestedUrls.some(u => u.includes('/dsh-browser/remote-worker.js'))).toBe(true)

    // Emergency `?host=local` escape hatch recovers directly to Local Mode AND clears localStorage.
    await page.goto('/?host=local')
    await page.waitForFunction(() => Boolean((window as unknown as { __DSH_BROWSER__?: { hostMode?: string } }).__DSH_BROWSER__?.hostMode === 'local'))
    const storedAfterEscape = await page.evaluate(() => localStorage.getItem('dsh-browser:active-host'))
    expect(storedAfterEscape).toBeNull()

    await page.evaluate(async () => {
      const api = (window as unknown as {
        __DSH_BROWSER__: { remoteHosts: { delete(id: string): Promise<unknown> } }
      }).__DSH_BROWSER__
      await api.remoteHosts.delete('e2e-wisp-box')
    })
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
            list(): Promise<{ hostKeyFingerprint: string }[]>
          }
        } }).__DSH_BROWSER__
        await api.setPreferences({ wispUrl: url })
        const ssh = api.remoteHosts
        await ssh.save({ id: 'plain', label: 'Plain SSH', transport: 'wisp', host: '127.0.0.1', port,
          username: 'alice', authMethod: 'password', workingDirectory: '/srv/demo project' })
        await ssh.setSecret('plain', { password: 'e2e-ssh-password' })
        const cwd = await ssh.check('plain')
        return { cwd, fingerprint: (await ssh.list())[0]?.hostKeyFingerprint }
      }, { port: target.info.sshPort, url: relay.url })
      const modal = page.locator('#dsh-remote-host-modal')
      await Promise.race([modal.waitFor(), result])
      await expect(modal).toContainText(target.info.fingerprint)
      await modal.getByRole('button', { name: /Trust and continue|信任并继续/ }).click()
      expect(await result).toEqual({ cwd: '/srv/demo project', fingerprint: target.info.fingerprint })
      expect(optional).toEqual([])
    } finally {
      target.close()
      await relay.close()
    }
  })

  test('boots Remote Mode end-to-end over SSH + Wisp (TOFU, bootstrap, HTTP cookie, FIFO WS mux, plugin mount, zero Tailscale/VM)', async ({ page }) => {
    test.setTimeout(60_000)
    const mockHost = await startMockRemoteHost()
    const wispSrv = await startLoopbackWispServer()

    try {
      const requestedUrls: string[] = []
      page.on('request', (req) => { requestedUrls.push(req.url()) })

      await page.goto('/')
      await page.waitForFunction(() => Boolean((window as unknown as { __DSH_BROWSER__?: { hostMode?: string } }).__DSH_BROWSER__?.hostMode === 'local'))

      // Save our Wisp SSH host and tab-ephemeral password in RemoteHostStore.
      await page.evaluate(async ({ sshPort, wispUrl }) => {
        const api = (window as unknown as {
          __DSH_BROWSER__: {
            remoteHosts: {
              save(h: Record<string, unknown>): Promise<unknown>
              setSecret(id: string, secret: Record<string, unknown>, persist?: boolean): Promise<unknown>
            }
          }
        }).__DSH_BROWSER__

        await api.remoteHosts.save({
          id: 'e2e-live-wisp',
          label: 'Live Wisp SSH',
          transport: 'wisp',
          wispUrl,
          host: '127.0.0.1',
          port: sshPort,
          username: 'alice',
          authMethod: 'password',
          mode: 'managed',
          launchCommand: 'dsh web',
        })
        await api.remoteHosts.setSecret('e2e-live-wisp', { password: 'e2e-ssh-password' }, false)
        localStorage.setItem('dsh-browser:active-host', 'remote:e2e-live-wisp')
      }, { sshPort: mockHost.info.sshPort, wispUrl: wispSrv.url })

      // Unload the Local Mode page and its dsh-host Worker before recording Remote Mode requests.
      await page.goto('about:blank')
      requestedUrls.length = 0
      await page.goto('/', { waitUntil: 'domcontentloaded' })

      // 1. TOFU host-key modal appears with the exact Ed25519 SHA-256 fingerprint -> click Trust.
      const modal = page.locator('#dsh-remote-host-modal')
      await expect(modal).toBeVisible({ timeout: 20_000 })
      await expect(modal).toContainText(mockHost.info.fingerprint)
      await modal.getByRole('button', { name: /Trust and continue|信任并继续/ }).click()

      // 2. Wait for Remote Mode boot to finish (GET / replayed + __DSH_BOOT_READY__ resolved).
      await page.waitForFunction(
        () => (window as unknown as { __REMOTE_INLINE_MARKER__?: string; __REMOTE_PLUGIN_SCRIPT_RAN__?: boolean }).__REMOTE_INLINE_MARKER__ === 'ok'
          && (window as unknown as { __REMOTE_PLUGIN_SCRIPT_RAN__?: boolean }).__REMOTE_PLUGIN_SCRIPT_RAN__ === true,
        { timeout: 20_000 },
      )

      // 3. Verify zero local VM / VFS / Tailscale / EasyTier requests occurred.
      expect(requestedUrls.some(u => u.includes('/dsh-browser/remote-worker.js'))).toBe(true)
      expect(requestedUrls.some(u => /\/ssh\.[a-f0-9]{16}\.wasm\.gz$/.test(new URL(u).pathname))).toBe(true)
      expect(requestedUrls.some(u => u.includes('/dsh-browser/worker.js'))).toBe(false)
      expect(requestedUrls.some(u => u.includes('/dsh-browser/tailscale-worker.js'))).toBe(false)
      expect(requestedUrls.some(u => u.includes('/dsh-browser/easytier-worker.js'))).toBe(false)
      expect(requestedUrls.some(u => u.includes('vfs-image.'))).toBe(false)

      // 4. Verify cookie-authenticated HTTP POST, patched window.fetch('/api/*'),
      //    strictly FIFO WebSocket /api/remote.mux (20 messages), TOFU pin persistence,
      //    and @dsh-browser/browser-workspace mounting via loader.create.
      const checks = await page.evaluate(async () => {
        const win = window as unknown as {
          __DSH_TRANSPORT__: {
            fetch(input: string, init?: RequestInit): Promise<Response>
            createWebSocket(url: string): {
              send(data: string): void
              close(code?: number, reason?: string): void
              addEventListener(type: string, fn: (ev: { data?: unknown }) => void, opts?: { once?: boolean }): void
            }
          }
          __ModuleLoader__: {
            loaded: string[]
            create(opts: unknown): {
              entries: { start(loader: { create(i: { name: string }): Promise<unknown> }, manifest: unknown): Promise<void> }
            }
          }
          __DSH_BROWSER__: {
            remoteHosts: { list(): Promise<Array<{ id: string; hostKeyFingerprint?: string }>> }
          }
        }

        const directRes = await win.__DSH_TRANSPORT__.fetch('/api/echo', { method: 'POST', body: 'hello-wisp-ssh' })
        const directBody = await directRes.text()
        const directHdr = directRes.headers.get('x-remote-echo')

        const patchedRes = await window.fetch('/api/echo', { method: 'POST', body: 'patched-api' })
        const patchedBody = await patchedRes.text()

        const wsReceived = await new Promise<string[]>((resolveWs, rejectWs) => {
          const ws = win.__DSH_TRANSPORT__.createWebSocket('/api/remote.mux')
          const out: string[] = []
          const timer = setTimeout(() => { rejectWs(new Error(`WS timed out after ${out.length} msgs`)) }, 10_000)
          ws.addEventListener('close', (ev) => {
            if (out.length < 20) {
              clearTimeout(timer)
              rejectWs(new Error(`WS closed early after ${out.length} msgs: ${JSON.stringify(ev)}`))
            }
          })
          ws.addEventListener('message', (ev) => {
            out.push(String(ev.data))
            if (out.length === 20) {
              clearTimeout(timer)
              ws.close(1000, 'done')
              resolveWs(out)
            }
          })
          ws.addEventListener('open', () => {
            for (let i = 0; i < 20; i++) ws.send(`frame-${String(i).padStart(2, '0')}`)
          }, { once: true })
        })

        // Trigger the wrapped __ModuleLoader__.create().entries.start(...) hook.
        const createdPlugins: string[] = []
        const mod = win.__ModuleLoader__.create({})
        await mod.entries.start({
          async create(input: { name: string }) { createdPlugins.push(input.name) },
        }, {})

        const hosts = await win.__DSH_BROWSER__.remoteHosts.list()
        const pinnedFp = hosts.find(h => h.id === 'e2e-live-wisp')?.hostKeyFingerprint ?? null

        return {
          directStatus: directRes.status,
          directBody,
          directHdr,
          patchedBody,
          wsReceived,
          createdPlugins,
          loadedBundles: win.__ModuleLoader__.loaded,
          pinnedFp,
        }
      })

      expect(checks.directStatus).toBe(200)
      expect(checks.directBody).toBe('hello-wisp-ssh')
      expect(checks.directHdr).toBe('1')
      expect(checks.patchedBody).toBe('patched-api')
      expect(checks.wsReceived).toEqual(Array.from({ length: 20 }, (_, i) => `mux:frame-${String(i).padStart(2, '0')}`))
      expect(checks.createdPlugins).toContain('@dsh-browser/browser-workspace')
      expect(checks.loadedBundles).toContain('@dsh-browser/browser-workspace')
      expect(checks.pinnedFp).toBe(mockHost.info.fingerprint)

      // Clean up back to Local Mode.
      await page.goto('/?host=local')
      await page.waitForFunction(() => Boolean((window as unknown as { __DSH_BROWSER__?: { hostMode?: string } }).__DSH_BROWSER__?.hostMode === 'local'))
      await page.evaluate(async () => {
        const api = (window as unknown as {
          __DSH_BROWSER__: { remoteHosts: { delete(id: string): Promise<unknown> } }
        }).__DSH_BROWSER__
        await api.remoteHosts.delete('e2e-live-wisp')
      })
    } finally {
      mockHost.close()
      await wispSrv.close()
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

    // 1. Egress: Wisp by default, with the Wisp server always visible and the live route spelled out.
    const egress = page.getByRole('region', { name: '公网出口' })
    const meshes = page.getByRole('region', { name: '组网' })
    await expect(egress.getByRole('tab', { name: 'Wisp 代理' })).toHaveAttribute('aria-selected', 'true')
    await expect(egress.getByText('当前经 Wisp 代理（默认节点）。')).toBeVisible()
    await expect(egress.getByText('Wisp 代理服务器', { exact: true })).toBeVisible()
    // Both mesh connections are always reachable, independent of the egress choice.
    await expect(meshes.getByRole('button', { name: '连接 Tailscale' })).toBeVisible()
    await expect(meshes.getByRole('button', { name: '连接 EasyTier' })).toBeVisible()

    // EasyTier selected but not connected: the UI must report the outage.
    await egress.getByRole('tab', { name: 'EasyTier' }).click()
    await expect.poll(backend).toBe('easytier')
    await expect(egress.getByText(/EasyTier 未连接，需要代理的请求将失败/)).toBeVisible()
    await expect(egress.getByText('Wisp 代理服务器', { exact: true })).toBeVisible()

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
    await page.waitForFunction(() => Boolean((window as unknown as { __DSH_BROWSER__?: { hostMode?: string } }).__DSH_BROWSER__?.hostMode === 'local'))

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
