/**
 * End-to-end Playwright Test suite for `dist/` (Chrome + WebKit iPhone 13).
 *
 * Uses a persistent browser profile per test so OPFS `FileSystemSyncAccessHandle` is enabled in
 * both Chromium and WebKit (Chromium disables OPFS in incognito contexts).
 */
import { startMockRemoteHost, startLoopbackWispServer } from './ssh-fixture.ts'
import { ISOLATION_HEADERS } from '../src/edge/worker.js'
import { sshCommand } from '../src/shared/ssh-workspace.ts'
import type { EdgeLaunch, EdgeResponse } from '../src/worker/modules/edge/protocol.ts'
import { createServer, get } from 'node:http'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { unzipSync, zipSync } from 'fflate'
import { packTar } from '../vendor/deepseek-harness/packages/experimental/webworker-runtime/src/storage/tar.ts'
import { mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type Page } from '@playwright/test'
import { test } from './browser-fixture.ts'
import { mockModel } from './mock-model.ts'
import { experimentalPluginToggle, setExperimentalPlugin } from './plugins.ts'
import { buildBinaryOnnxModel } from './onnx-fixture.ts'

const ROOT = dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.E2E_PORT ?? 4319)
const LAN_IP = Object.values(networkInterfaces()).flat().find(i => i?.family === 'IPv4' && !i.internal)?.address
const LAN_BASE = LAN_IP === undefined ? undefined : `http://${LAN_IP}:${String(PORT)}/`

interface BrowserApiWindow {
  __DSH_BROWSER__: {
    updates: { check(): Promise<void> }
    setPreferences(prefs: { wispUrl: string }): Promise<unknown>
    remoteHosts: ReturnType<typeof import('../src/page/ssh.ts').sshWorkspaces> & {
      save(host: import('../src/remote/types.ts').RemoteHostConfig): Promise<unknown>
      setSecret(id: string, secret: { password: string }): Promise<unknown>
    }
    vmStatus(): Promise<{ running: boolean }>
    vmStop(): Promise<unknown>
    flush(): Promise<unknown>
    vmExec(file: string, args?: string[], options?: { cwd?: string; env?: Record<string, string>; syncAfter?: boolean }): Promise<{ exitCode: number | null; stdout: string; stderr: string }>
    writeFile(path: string, bytes: Uint8Array): Promise<unknown>
    exportWorkspaceZip(...dirs: string[]): Promise<{ blob: Blob; files: number }>
    importIntoWorkspace(files: readonly File[], dir?: string): Promise<{ imported: number }>
    storageStatus(): Promise<{ backend: 'opfs' }>
    resetStorage(): Promise<unknown>
    readFile(path: string): Promise<Uint8Array | null>
    importFiles(files: Array<{ path: string; bytes: Uint8Array }>): Promise<{ imported: number; skipped: number }>
  }
}

async function onboard(page: Page, preset: 'chat' | 'standard' = 'standard', url = '/'): Promise<void> {
  await page.goto(url)
  if (process.env.DSH_TEST_CHROME === '116') await page.locator('#chat-only').click()
  await finishOnboarding(page)
  if (preset === 'standard') await selectStandard(page)
}

async function finishOnboarding(page: Page, key = 'sk-test-0000000000000000'): Promise<void> {
  const preview = page.getByRole('button', { name: '继续', exact: true })
  const addKey = page.getByRole('button', { name: '添加 API Key' })
  await preview.or(addKey).first().waitFor({ timeout: 60_000 })
  if (await preview.isVisible()) await preview.click()
  await addKey.click()
  await page.getByPlaceholder('输入 API 密钥').fill(key)
  await page.getByRole('button', { name: '保存并继续' }).click()
  await page.locator('[data-composer-input]').waitFor()
}

async function selectStandard(page: Page) {
  const chat = page.getByRole('button', { name: '聊天模式' }).first()
  await chat.click()
  await page.getByText('标准模式', { exact: true }).last().click()
  await expect(page.getByRole('button', { name: '标准模式' }).first()).toBeVisible()
}

async function selectDefaultWorkspace(page: Page): Promise<void> {
  const chooser = page.getByRole('button', { name: '选择工作区', exact: true })
  if (await chooser.isVisible() && (await chooser.innerText()).includes('选择工作区')) {
    if (await chooser.getAttribute('aria-expanded') !== 'true') await chooser.click()
    await page.getByRole('menuitem', { name: '默认', exact: true }).click()
  }
}

async function selectSshDemo(page: Page, url: string, host: { sshPort: number; fingerprint: string }) {
  await page.evaluate(async ({ url, host }) => {
    const api = (window as unknown as BrowserApiWindow).__DSH_BROWSER__
    await api.setPreferences({ wispUrl: url })
    await api.remoteHosts.save({ id: 'remote', label: 'SSH Demo', username: 'alice', host: '127.0.0.1',
      port: host.sshPort, hostKeyFingerprint: host.fingerprint, workingDirectory: '/srv/demo project', transport: 'auto', authMethod: 'password' })
    await api.remoteHosts.setSecret('remote', { password: 'e2e-ssh-password' })
  }, { url, host })
  await selectStandard(page)
  await page.getByRole('button', { name: '工作区主机 · 本地 VM' }).click()
  const picker = page.getByRole('dialog', { name: '选择文件夹' })
  await picker.getByLabel('选择主机').selectOption('remote')
  await expect(picker.getByText('src', { exact: true })).toBeVisible()
  await picker.getByRole('button', { name: '打开', exact: true }).click()
  await expect(page.getByRole('button', { name: '工作区主机 · SSH Demo' })).toBeVisible()
  await expect(page.getByRole('button', { name: '标准模式' }).first()).toBeVisible()
}

async function send(page: Page, text: string): Promise<void> {
  // Workspace controls can briefly mount before the Chat projection arrives.
  if (await page.getByRole('button', { name: '标准模式' }).first().isVisible()) await selectDefaultWorkspace(page)
  const editor = page.locator('[data-composer-input]')
  await expect(editor).toBeEditable()
  await editor.click()
  await page.keyboard.type(text)
  await page.keyboard.press('Enter')
}

async function readText(page: Page, path: string): Promise<string | null> {
  return await page.evaluate(async (p) => {
    const bytes = await (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.readFile(p)
    return bytes === null ? null : new TextDecoder().decode(bytes)
  }, path)
}

async function choosePermission(page: Page, label: string): Promise<void> {
  await page.getByRole('button', { name: /工作区内修改|仅可查看|完全权限/ }).first().click()
  await page.getByText(label, { exact: true }).last().click()
  if (label === '完全权限') {
    await page.getByText('我已了解风险，并愿意继续').click()
    await page.getByRole('button', { name: '启用完全权限' }).click()
  }
}

async function openWorkspaceFiles(page: Page): Promise<void> {
  const files = page.getByRole('complementary', { name: '工作区文件' })
  if (await files.isVisible()) return
  const open = page.getByRole('button', { name: '打开右侧边栏', exact: true })
  await open.or(page.getByText('工作区文件', { exact: true })).first().waitFor()
  if (await open.isVisible()) await open.click()
  if (!(await files.isVisible())) await page.getByText('工作区文件', { exact: true }).click()
  await expect(files).toBeVisible()
}

// ── Cross-engine scenarios (Chrome + WebKit iPhone 13) ───────────────────────
test('the browser bundle offers Chat and Standard before the first turn', async ({ page }) => {
  await onboard(page)
  const preset = page.getByRole('button', { name: /标准模式|聊天模式/ }).first()
  await preset.click()
  for (const label of ['聊天模式', '标准模式']) {
    await expect(page.getByText(label, { exact: true }).last()).toBeVisible()
  }
})

test('boot', async ({ page }) => {
  const wheelRequests: string[] = []
  page.on('request', req => { if (req.url().includes('/wheels/')) wheelRequests.push(req.url()) })
  await page.goto('/')
  await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })
  await expect(page.locator('#boot-progress')).toHaveCount(0)
  const phases = await page.evaluate(() => performance.getEntriesByType('mark')
    .map(entry => entry.name).filter(name => name.startsWith('dsh:')))
  expect(phases).toEqual(['dsh:runtime', 'dsh:storage', 'dsh:download', 'dsh:unpack', 'dsh:restore', 'dsh:host', 'dsh:client', 'dsh:mounted'])
  const polyfilled = await page.evaluate(() => typeof Symbol.dispose === 'symbol' && typeof Symbol.asyncDispose === 'symbol')
  expect(polyfilled).toBe(true)
  const status = await page.evaluate(() => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.storageStatus())
  expect(status.backend).toBe('opfs')
  expect(wheelRequests).toEqual([])
})

async function openPluginList(page: Page) {
  const sidebar = page.getByRole('button', { name: '打开侧边栏' }).last()
  if (await sidebar.isVisible()) await sidebar.click()
  await page.getByText('插件', { exact: true }).first().click()
}

test('session recovery respects a disabled plugin after reload', async ({ page }) => {
  await onboard(page, 'chat')
  const search = page.getByRole('searchbox', { name: '搜索插件名称' })
  await openPluginList(page)
  await search.fill('会话续跑')
  await setExperimentalPlugin(page, '会话续跑', false)
  await page.evaluate(() => (window as unknown as BrowserApiWindow).__DSH_BROWSER__.flush())
  await page.reload()
  await page.locator('[data-composer-input]').waitFor()
  await openPluginList(page)
  await search.fill('会话续跑')
  await expect(await experimentalPluginToggle(page, '会话续跑')).not.toBeChecked()
})

test('bundled connectors show their saved switch while missing connectors offer installation', async ({ page }) => {
  test.setTimeout(100_000)
  await onboard(page, 'chat')
  await openPluginList(page)
  const search = page.getByRole('searchbox', { name: '搜索插件名称' })
  await search.fill('连接器')
  await setExperimentalPlugin(page, '连接器', true)
  const openConnector = async (name: string) => {
    const back = page.getByRole('button', { name: '返回插件列表', exact: true })
    if (await back.isVisible()) await back.click()
    await search.fill(name)
    await page.locator('[data-mine-group="connectors"]').getByRole('button', { name, exact: true }).click()
  }
  await openConnector('飞书')
  const feishu = page.getByRole('switch', { name: '启用 飞书', exact: true })
  await expect(feishu).toBeVisible()
  await expect(feishu).not.toBeChecked()
  await feishu.click()
  await expect(feishu).toBeChecked()
  await page.evaluate(() => (window as unknown as BrowserApiWindow).__DSH_BROWSER__.flush())
  await page.reload()
  await page.locator('[data-composer-input]').waitFor()
  await openPluginList(page)
  await openConnector('飞书')
  await expect(feishu).toBeChecked()
  await expect(page.getByRole('button', { name: '安装 飞书' })).toHaveCount(0)
  const preview = page.locator('[data-plugin-preview] [aria-busy="false"] img')
  await expect(preview).toBeVisible()
  await feishu.click()
  await expect(feishu).not.toBeChecked()
  await openConnector('钉钉')
  await expect(page.getByRole('button', { name: '安装 钉钉' })).toBeVisible()
  await expect(preview).toBeVisible()
})

test('PWA applies updates on launch and preserves an active session during manual checks', async ({ page, context, baseURL }) => {
  test.setTimeout(100_000)
  // Publish successive builds on a private origin without rewriting dist under parallel tests.
  let build = '111111111111'
  let broken = false
  const server = createServer((req, res) => {
    const url = new URL(req.url!, baseURL)
    if (url.pathname === '/sw.js' || url.pathname === '/' || url.pathname === '/index.html') {
      const script = url.pathname === '/sw.js'
      const source = readFileSync(join(ROOT, '../dist', script ? 'sw.js' : 'index.html'), 'utf8')
      const version = broken && !script ? '000000000000' : build
      res.writeHead(200, { ...ISOLATION_HEADERS, 'content-type': script ? 'text/javascript' : 'text/html', 'cache-control': 'no-cache' })
      res.end(source.replace(/\?v=[0-9a-f]{12}/g, '?v=' + version))
      return
    }
    get(url, upstream => {
      res.writeHead(upstream.statusCode!, upstream.headers)
      upstream.pipe(res)
    }).on('error', () => res.destroy())
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Missing update fixture port')
    const version = () => page.locator('script[src*="dsh-browser/bootstrap.js"]').getAttribute('src')
    const notice = page.getByRole('region', { name: '有新版本可用' })
    const input = page.locator('[data-composer-input]')
    await page.setViewportSize({ width: 390, height: 740 })
    await onboard(page, 'chat', `http://127.0.0.1:${addr.port}/`)
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
    await expect(notice).toHaveCount(0)
    await input.fill('unfinished text')
    await page.evaluate(() => (window as unknown as BrowserApiWindow).__DSH_BROWSER__.writeFile(
      '/workspaces/default/keep.txt', new TextEncoder().encode('saved')))
    build = '222222222222'
    await page.evaluate(async () => (window as unknown as BrowserApiWindow).__DSH_BROWSER__.updates.check())
    await expect(page.locator('[data-composer-seat]').locator(notice)).toBeVisible()
    await expect(notice).toHaveCount(1)
    await expect(notice).toContainText('重载会断开终端连接')
    await expect(input).toBeFocused()
    expect(await version()).toContain('111111111111')
    await expect(input).toContainText('unfinished text')
    await expect.poll(() => notice.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
    await notice.getByRole('button', { name: '稍后' }).click()
    await expect(notice).toBeHidden()
    await expect(input).toContainText('unfinished text')
    const settings = async () => {
      await page.getByRole('button', { name: '打开侧边栏' }).last().click()
      await page.getByText('更多').last().click()
      await page.getByText('设置', { exact: true }).click()
      return page.getByRole('region', { name: '版本与更新' })
    }
    const updates = await settings()
    await expect(updates).toContainText('DSH Anywhere 111111111111')
    await expect(updates).toContainText('待启用版本 222222222222')
    await context.setOffline(true)
    await updates.getByRole('button', { name: '立即重载' }).click()
    await expect.poll(version).toContain('222222222222')
    await input.waitFor()
    expect(await page.evaluate(() => crossOriginIsolated && typeof SharedArrayBuffer === 'function')).toBe(true)
    await expect(notice).toHaveCount(0)
    expect(await readText(page, '/workspaces/default/keep.txt')).toBe('saved')
    await context.setOffline(false)
    await settings()
    await expect(updates).toContainText('DSH Anywhere 222222222222')
    const check = updates.getByRole('button', { name: '检查更新' })
    await check.click()
    await expect(updates).toContainText('已是最新版本')
    // A stale index at the CDN must not replace the installed shell.
    broken = true
    build = '333333333333'
    await check.click()
    await expect(updates).toContainText('更新失败')
    await expect(notice).toHaveCount(0)
    broken = false
    build = '444444444444'
    await check.click()
    await expect(updates).toContainText('444444444444')
    await page.reload()
    await input.waitFor()
    expect(await version()).toContain('444444444444')
    await expect(notice).toHaveCount(0)

    // A cached launch must catch a controller change even if the new worker wins the boot race.
    build = '555555555555'
    await page.reload()
    await expect.poll(version).toContain('555555555555')
    await input.waitFor()
    await expect(notice).toHaveCount(0)
    expect(await readText(page, '/workspaces/default/keep.txt')).toBe('saved')
    broken = true
    build = '666666666666'
    await page.reload()
    await input.waitFor()
    expect(await version()).toContain('555555555555')
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('published chat artwork is available offline after installation', async ({ page, context }) => {
  const dir = 'plugins/@deepseek-ai/dsh-client-ui-chat/assets'
  const artwork = readdirSync(join(ROOT, '../dist', dir)).find(name => name.startsWith('running-whale@'))
  expect(artwork).toBeDefined()
  await page.goto('/')
  expect(await page.evaluate(() => crossOriginIsolated && typeof SharedArrayBuffer === 'function')).toBe(true)
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
  await context.setOffline(true)
  const width = await page.evaluate(async path => {
    const image = new Image()
    image.src = path
    await image.decode()
    return image.naturalWidth
  }, `./${dir}/${encodeURIComponent(artwork!)}`)
  expect(width).toBeGreaterThan(0)
})

test('Edge.js reuses the runtime offline with fresh sandboxes and stdin', async ({ page, context }) => {
  test.setTimeout(100_000)
  await page.goto('/')
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
  const run = () => page.evaluate(async () => {
    const version = new URL(document.querySelector<HTMLScriptElement>('script[src*="dsh-browser/bootstrap.js"]')!.src).search
    const manifest = await (await fetch('/vm/distro-manifest.json' + version)).json()
    const worker = new Worker('/dsh-browser/edge-worker.js' + version, { type: 'module' })
    const command = (script: string, input: string, env: Record<string, string> = {}) =>
      new Promise<string>((resolve, reject) => {
        let output = ''
        worker.onerror = event => reject(new Error(event.message))
        worker.onmessage = ({ data }: MessageEvent<EdgeResponse>) => {
          if (data.type === 'error') reject(new Error(data.message))
          else if (data.type === 'exit') data.code === 0 ? resolve(output.trim()) : reject(new Error(output))
          else if (data.type !== 'download') output += new TextDecoder().decode(data.bytes)
        }
        worker.postMessage({
          type: 'launch', command: 'node', args: ['-e', script], cwd: '/workspace',
          archive: { url: new URL(manifest.edge, location.href).href, bytes: manifest.edgeBytes }, env, mounts: [],
        } satisfies EdgeLaunch)
        worker.postMessage({ type: 'stdin', bytes: input })
        worker.postMessage({ type: 'eof' })
      })
    try {
      const read = "process.stdin.on('data', chunk => console.log(chunk.toString()))"
      const first = await command("require('fs').writeFileSync('private', process.env.MARKER);" + read, 'one', { MARKER: 'first' })
      const second = await command("console.log(require('fs').existsSync('private'), process.env.MARKER);" + read, 'two')
      return [first, second]
    } finally {
      worker.terminate()
    }
  })
  await page.locator('[data-composer-input]').waitFor()
  expect(await run()).toEqual(['one', 'false undefined\ntwo'])
  await context.setOffline(true)
  await page.reload()
  await page.locator('[data-composer-input]').waitFor()
  expect(await run()).toEqual(['one', 'false undefined\ntwo'])
})

test('kwbox shares files, streams and exit codes between Linux and Node', async ({ page }) => {
  test.setTimeout(100_000)
  await page.goto('/')
  await page.locator('[data-composer-input]').waitFor()
  const result = await page.evaluate(() => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.vmExec('bash', ['-ec', `
    for tool in node npm pnpm npx; do test "$(command -v "$tool")" = /run/kw/bin/"$tool"; done
    mkdir 'with space'
    cd 'with space'
    echo linux > input
    printf 'temp' > /tmp/kw-input
    cat > script.cjs <<'JS'
const fs = require('node:fs')
if (require('node:os').tmpdir() !== '/tmp') throw new Error('Expected a shared Node temporary directory')
if (process.env.XDG_CACHE_HOME || process.env.PIP_NO_CACHE_DIR) throw new Error('Unexpected Linux cache defaults in Node')
let text = ''
process.stdin.on('data', chunk => text += chunk)
process.stdin.on('end', () => {
  fs.writeFileSync('result', fs.readFileSync('input', 'utf8').trim() + ':' + text)
  fs.writeFileSync('/root/kw-home', process.env.MARKER)
  fs.writeFileSync('/tmp/kw-output', fs.readFileSync('/tmp/kw-input'))
  console.log(process.cwd(), process.argv[2])
  console.error('kw-stderr')
})
JS
    printf pipe | MARKER=home node script.cjs 'one arg'
    test "$(cat result /tmp/kw-output /root/kw-home)" = 'linux:pipetemphome'
    echo +linux >> result
    node -e 'console.log(require("fs").readFileSync("result","utf8").trim()); process.exit(7)'
  `], { cwd: '/workspaces/default' }))
  expect(result.exitCode, result.stderr).toBe(7)
  expect(result.stdout.trim()).toBe('/workspaces/default/with space one arg\nlinux:pipe+linux')
  expect(result.stderr).toContain('kw-stderr')
  expect(await readText(page, '/workspaces/default/with space/result')).toBe('linux:pipe+linux\n')
})

test('kwbox installs local dependencies and runs their scripts and bin entries offline', async ({ page }) => {
  test.setTimeout(160_000)
  await page.goto('/')
  await page.locator('[data-composer-input]').waitFor()
  const result = await page.evaluate(() => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.vmExec('bash', ['-ec', `
    mkdir pkg nm pm
    echo '{"name":"local-cli","version":"1.0.0","bin":{"say":"cli.cjs"}}' > pkg/package.json
    printf '#!/usr/bin/env node\\nconsole.log("cli-ok")\\n' > pkg/cli.cjs
    echo 'module.exports = 42' > pkg/index.js
    echo '{"name":"nm","version":"1.0.0","scripts":{"check":"node check.cjs"}}' > nm/package.json
    echo 'require("fs").writeFileSync("answer",String(require("local-cli")))' > nm/check.cjs
    cp nm/check.cjs pm/
    cd nm
    npm install --offline --no-audit --no-fund ../pkg
    test -f package-lock.json
    test -x node_modules/.bin/say
    npm run check
    test "$(cat answer)" = 42
    npx --offline say
    cd ../pm
    echo '{"name":"pm","version":"1.0.0","dependencies":{"local-cli":"file:../pkg"},"scripts":{"check":"node check.cjs"}}' > package.json
    pnpm install --offline
    test -f pnpm-lock.yaml
    cmp ../pkg/index.js node_modules/local-cli/index.js
    pnpm run check
    test "$(cat answer)" = 42
  `], { cwd: '/workspaces/default' }))
  expect(result.exitCode, result.stdout + result.stderr).toBe(0)
  expect(result.stdout).toContain('cli-ok')
})

test('kwbox routes Node fetch, npm, pnpm and npx through the configured Wisp relay', async ({ page }) => {
  test.setTimeout(140_000)
  // This name resolves only at the test relay. No CORS headers or public registry access.
  const hostname = 'registry.kwbox.test'
  const relay = await startLoopbackWispServer(hostname)
  const pkg = { name: 'kwbox-demo', version: '1.0.0', bin: { 'kwbox-demo': 'bin.cjs' } }
  const archive = gzipSync(packTar({
    'package/package.json': Buffer.from(JSON.stringify(pkg)),
    'package/bin.cjs': Buffer.from('#!/usr/bin/env node\nconsole.log(require("./index.js"))\n'),
    'package/index.js': Buffer.from('module.exports = "registry-ok"'),
  }))
  let registry = ''
  let downloads = 0
  const server = createServer((req, res) => {
    if (req.url === '/kwbox-demo.tgz') {
      downloads++
      res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(archive)
    } else if (req.url === '/kwbox-demo') {
      const dist = { tarball: registry + 'kwbox-demo.tgz', integrity: 'sha512-' + createHash('sha512').update(archive).digest('base64') }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        name: pkg.name, 'dist-tags': { latest: pkg.version }, versions: { [pkg.version]: { ...pkg, dist } },
      }))
    } else res.writeHead(404).end()
  })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing registry address')
    registry = 'http://' + hostname + ':' + address.port + '/'
    await page.goto('/')
    await page.locator('[data-composer-input]').waitFor()
    const result = await page.evaluate(async ({ wispUrl, registry }) => {
      const api = (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__
      await api.setPreferences({ wispUrl })
      return api.vmExec('bash', ['-ec', `
        export npm_config_registry=${registry} npm_config_fetch_retries=0 npm_config_fund=false npm_config_audit=false
        node -e 'fetch(process.env.npm_config_registry+"kwbox-demo").then(r=>r.json()).then(x=>console.log(x.name))'
        mkdir npm-project pnpm-project
        echo '{"name":"test","version":"1.0.0"}' > npm-project/package.json
        cp npm-project/package.json pnpm-project/
        (cd npm-project && npm install kwbox-demo && cat node_modules/kwbox-demo/index.js)
        (cd pnpm-project && pnpm add kwbox-demo && node -p 'require("kwbox-demo")')
        npx --yes kwbox-demo
      `], { cwd: '/workspaces/default' })
    }, { wispUrl: relay.url, registry })
    expect(result.exitCode, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toContain('kwbox-demo')
    expect(result.stdout.match(/registry-ok/g)).toHaveLength(3)
    expect(downloads).toBeGreaterThanOrEqual(2)
    expect(relay.connections).toBeGreaterThanOrEqual(4)
  } finally {
    server.closeAllConnections()
    server.close()
    await relay.close()
  }
})

test('upload', async ({ page }) => {
  await onboard(page)
  await page.locator('[data-composer-input]').locator('xpath=ancestor::*[.//button][2]').getByRole('button').first().click()
  const chooser = page.waitForEvent('filechooser')
  await page.getByText('文件', { exact: true }).click()
  const bytes = Buffer.alloc(5 * 1024 * 1024 + 17, 'upload body\n')
  const digest = createHash('sha256').update(bytes).digest('hex')
  await (await chooser).setFiles({ name: 'note.txt', mimeType: 'text/plain', buffer: bytes })
  await page.getByText('note.txt').first().waitFor()
  const path = `/root/.dsh/attachments/v1/files/${digest.slice(0, 2)}/${digest}/note.txt`
  await expect.poll(() => page.evaluate(async p => {
    const stored = await (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.readFile(p)
    if (!stored) return null
    const hash = await crypto.subtle.digest('SHA-256', new Uint8Array(stored))
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  }, path)).toBe(digest)
})

test('a 500 MiB composer upload is readable in place by guest Python', async ({ page }) => {
  test.setTimeout(150_000)
  await onboard(page)
  const dir = mkdtempSync(join(tmpdir(), 'dsh-composer-'))
  const name = 'large-attachment.bin'
  const file = join(dir, name)
  const hash = createHash('sha256')
  const block = Buffer.alloc(1024 * 1024)
  for (let i = 0; i < 500; i++) hash.update(block)
  const expected = hash.digest('hex')
  try {
    writeFileSync(file, '')
    truncateSync(file, 500 * block.length)
    await page.locator('[data-composer-input]').locator('xpath=ancestor::*[.//button][2]').getByRole('button').first().click()
    const chooser = page.waitForEvent('filechooser')
    await page.getByText('文件', { exact: true }).click()
    await (await chooser).setFiles(file)
    const path = `/root/.dsh/attachments/v1/files/${expected.slice(0, 2)}/${expected}/${name}`
    await expect.poll(() => page.evaluate(async p => {
      const { stdout } = await (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.vmExec('stat', ['-c', '%s', p])
      return stdout.trim()
    }, path), { timeout: 60_000 }).toBe(String(500 * block.length))
    const result = await page.evaluate(path => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.vmExec('python3', [
      '-c', 'import hashlib,sys; f=open(sys.argv[1], "rb"); print(hashlib.file_digest(f,"sha256").hexdigest())', path,
    ]), path)
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.stdout.trim()).toBe(expected)
    const guestHash = createHash('sha256')
    for (let i = 0; i < 160; i++) guestHash.update(block)
    const written = await page.evaluate(() => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.vmExec(
      'sh', ['-ec', 'dd if=/dev/zero of=guest-160.bin bs=1048576 count=160 conv=fsync && sha256sum guest-160.bin'],
      { cwd: '/workspaces/default' },
    ))
    expect(written.exitCode, written.stderr).toBe(0)
    expect(written.stdout.split(' ')[0]).toBe(guestHash.digest('hex'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('both Python venv modes and a local pip install work in the shared workspace', async ({ page }) => {
  test.setTimeout(240_000)
  await onboard(page)
  const { zipSync, strToU8 } = await import('fflate')
  const name = 'workspace_fixture'
  const metadata = name + '-0.1.dist-info/'
  const files = {
    [name + '.py']: strToU8('VALUE = 42\n'),
    [metadata + 'METADATA']: strToU8('Metadata-Version: 2.1\nName: workspace-fixture\nVersion: 0.1\n'),
    [metadata + 'WHEEL']: strToU8('Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n'),
  }
  const record = metadata + 'RECORD'
  const wheel = '/workspaces/default/' + name + '-0.1-py3-none-any.whl'
  await page.evaluate(async ({ path, bytes }) => {
    await (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.writeFile(path, Uint8Array.from(bytes))
  }, { path: wheel, bytes: Array.from(zipSync({ ...files, [record]: strToU8([...Object.keys(files), record].map(path => path + ',,\n').join('')) })) })
  const result = await page.evaluate(wheel => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.vmExec('sh', ['-ec', [
    'python -m venv .venv',
    'test -L .venv/lib64 && test -L .venv/bin/python',
    '.venv/bin/python -m pip install --disable-pip-version-check --no-index --no-compile "$1"',
    '.venv/bin/python -c "import workspace_fixture; assert workspace_fixture.VALUE == 42"',
    // Bootstrapping pip again costs a minute of guest CPU; the first venv's pip installs into this one.
    'python -m venv --copies --without-pip .venv-copies',
    'test -L .venv-copies/lib64 && test ! -L .venv-copies/bin/python',
    '.venv/bin/python -m pip --python .venv-copies/bin/python install --disable-pip-version-check --no-index --no-compile "$1"',
    '.venv-copies/bin/python -c "import workspace_fixture; assert workspace_fixture.VALUE == 42"',
  ].join('\n'), 'venv', wheel], { cwd: '/workspaces/default', env: { PYTHONDONTWRITEBYTECODE: '1' } }), wheel)
  expect(result.exitCode, result.stderr).toBe(0)
})

test('guest writes and symlinks survive reload and ZIP skips the links', { tag: '@sandbox' }, async ({ page }) => {
  test.setTimeout(120_000)
  await onboard(page)
  const result = await page.evaluate(() => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.vmExec(
    'sh', ['-ec', [
      'printf "from Linux\n" > vm-reload.txt',
      'touch "$TMPDIR/before-reload" "$XDG_CACHE_HOME/before-reload"',
      'ln -s vm-reload.txt working-link',
      'ln -s /tmp/does-not-exist broken-link',
      'test "$(readlink working-link)" = vm-reload.txt',
      'ls -l working-link | grep -q "working-link -> vm-reload.txt"',
    ].join('\n')], { cwd: '/workspaces/default' },
  ))
  expect(result.exitCode, result.stderr).toBe(0)
  await page.reload()
  await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })
  expect(await readText(page, '/workspaces/default/vm-reload.txt')).toBe('from Linux\n')
  expect(await readText(page, '/workspaces/default/working-link')).toBe('from Linux\n')
  const imported = await page.evaluate(async () => {
    const api = (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__
    const { blob } = await api.exportWorkspaceZip('/workspaces/default')
    return await api.importIntoWorkspace([new File([blob], 'workspace.zip')], '/workspaces/round-trip')
  })
  expect(imported.imported).toBeGreaterThan(0)
  expect(await readText(page, '/workspaces/round-trip/vm-reload.txt')).toBe('from Linux\n')
  expect(await readText(page, '/workspaces/round-trip/working-link')).toBeNull()
  const after = await page.evaluate(() => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.vmExec(
    'sh', ['-ec', [
      'test -L broken-link && rm working-link broken-link && test -f vm-reload.txt',
      'test ! -e "$TMPDIR/before-reload"',
      'test ! -e "$XDG_CACHE_HOME/before-reload"',
      'git init -q /tmp/symlink-source',
      'ln -s target /tmp/symlink-source/link',
      'git -C /tmp/symlink-source add link',
      'git -C /tmp/symlink-source -c user.name=Probe -c user.email=probe@example.test commit -qm "add link"',
      'git clone -q --no-local /tmp/symlink-source linked-repo',
      'test -L linked-repo/link && test -z "$(git -C linked-repo status --porcelain)"',
    ].join('\n')],
    { cwd: '/workspaces/default' },
  ))
  expect(after.exitCode, after.stderr).toBe(0)
})

test('local workspace asks before downloading missing Linux assets and never boots during selection', async ({ page, context }) => {
  test.setTimeout(120_000)
  const assets: string[] = []
  context.on('request', req => {
    if (/\/(unkernel\..*\.wasm|alpine-core\..*\.erofs)/.test(req.url())) assets.push(req.url())
  })
  await onboard(page)
  const host = page.getByRole('button', { name: '工作区主机 · 本地 VM' })
  const picker = page.getByRole('dialog', { name: '选择文件夹' })
  const prompt = page.getByRole('dialog', { name: '下载本地 VM？' })
  const pick = async () => {
    await host.click()
    await picker.getByRole('button', { name: 'default', exact: true }).click()
    await picker.getByRole('button', { name: '打开', exact: true }).click()
  }
  await pick()
  await expect(prompt).toContainText(/[\d.]+ MB/)
  await prompt.getByRole('button', { name: '取消' }).click()
  await expect(picker).toBeVisible()
  await picker.getByRole('button', { name: '取消', exact: true }).click()
  expect(assets).toEqual([])
  await page.getByRole('button', { name: '选择工作区', exact: true }).click()
  await page.getByRole('menuitem', { name: '默认', exact: true }).click()
  await prompt.getByRole('button', { name: '下载并继续' }).click()
  await expect(page.getByRole('dialog', { name: /下载本地 VM|正在准备本地 Linux/ })).toBeHidden()
  await expect(picker).toBeHidden()
  const status = await page.evaluate(() => (window as unknown as BrowserApiWindow).__DSH_BROWSER__.vmStatus())
  expect(status.running).toBe(false)
  await page.reload()
  await pick()
  await expect(picker).toBeHidden()
  await expect(prompt).toHaveCount(0)
  expect(assets.filter(url => url.includes('unkernel.'))).toHaveLength(1)
  expect(assets.filter(url => url.includes('alpine-core.'))).toHaveLength(1)
})

test('the directory picker starts at /workspaces', async ({ page }) => {
  await onboard(page)
  const sidebar = page.getByRole('button', { name: '打开侧边栏' }).last()
  if (await sidebar.isVisible()) await sidebar.click()
  const add = page.getByRole('button', { name: '添加工作区' }).first()
  if (await add.isVisible()) {
    await add.click()
  } else {
    await page.getByRole('button', { name: /选择工作区|默认/ }).first().click()
    await page.getByRole('menuitem', { name: '添加工作区…' }).click()
  }
  const dialog = page.getByRole('dialog', { name: '选择文件夹' })
  await expect(dialog.getByText('workspaces', { exact: true }).first()).toBeVisible()
  await expect(dialog.getByText('default', { exact: true })).toBeVisible()
})

async function officeFixtures() {
  const { zipSync, strToU8 } = await import('fflate')
  const docx = zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:rPr><w:b/><w:sz w:val="36"/></w:rPr><w:t>Word 预览测试 — Hello DOCX</w:t></w:r></w:p><w:p><w:r><w:t>这是一段中文正文，用于验证浏览器端 Office 渲染效果。</w:t></w:r></w:p></w:body></w:document>'),
  })
  const pptx = zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>'),
    'ppt/_rels/presentation.xml.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>'),
    'ppt/presentation.xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/></p:presentation>'),
    'ppt/slides/slide1.xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="685800"/><a:ext cx="7772400" cy="1143000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="3200" b="1"/><a:t>PPT 幻灯片测试 — Hello PPTX</a:t></a:r></a:p><a:p><a:r><a:rPr lang="zh-CN" sz="2000"/><a:t>第一条要点：纯浏览器渲染成功</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'),
  })
  return [
    { path: 'demo.docx', b64: Buffer.from(docx).toString('base64') },
    { path: 'deck.pptx', b64: Buffer.from(pptx).toString('base64') },
  ]
}

test.describe('Touch Files panel', () => {
  test.use({ hasTouch: true })

  test('opens folder actions without toggling the folder, transfers files and previews Word', async ({ page }) => {
    test.setTimeout(120_000)
    await onboard(page)
    await page.evaluate((items) => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.importFiles(
      items.map(i => ({ path: 'Folder/' + i.path, bytes: Uint8Array.from(atob(i.b64), c => c.charCodeAt(0)) })),
    ), await officeFixtures())
    await selectDefaultWorkspace(page)
    const download = page.getByRole('button', { name: '下载并继续' })
    if (await download.isVisible()) await download.click()
    await openWorkspaceFiles(page)
    const actions = (name: string) => page.getByRole('button', { name: '“' + name + '”的操作', exact: true })
    await actions('/workspaces/default').tap()
    await expect(page.getByText('上传文件到此处')).toBeVisible()
    await page.keyboard.press('Escape')

    await actions('Folder').tap()
    const word = page.getByRole('button', { name: 'demo.docx', exact: true })
    await expect(word).toHaveCount(0)
    const chooser = page.waitForEvent('filechooser')
    await page.getByText('上传文件到此处').tap()
    await (await chooser).setFiles({ name: 'touch.txt', mimeType: 'text/plain', buffer: Buffer.from('touch') })
    await expect.poll(() => readText(page, '/workspaces/default/Folder/touch.txt')).toBe('touch')
    await actions('Folder').tap()
    const zip = page.waitForEvent('download')
    await page.getByText('下载为 ZIP').tap()
    expect((await zip).suggestedFilename()).toBe('Folder.zip')

    await page.getByRole('button', { name: 'Folder', exact: true }).tap()
    await actions('demo.docx').tap()
    const file = page.waitForEvent('download')
    await page.getByText('下载', { exact: true }).tap()
    expect((await file).suggestedFilename()).toBe('demo.docx')
    await word.tap()
    await expect(page.locator('[data-pdf-preview]:visible .textLayer').first()).toContainText('这是一段中文正文', { timeout: 60_000 })
  })
})

test('iPhone landscape keeps the drawer, draft and send button within the keyboard viewport', async ({ page, browserName }) => {
  test.skip(browserName !== 'webkit', 'iPhone layout')
  // Desktop WebKit reports zero safe-area insets even with an iPhone viewport.
  const shell = readFileSync(join(ROOT, '../ios/App.css'), 'utf8')
  await page.addInitScript(css => {
    document.addEventListener('DOMContentLoaded', () => {
      document.documentElement.setAttribute('data-compact-layout', '')
      const style = document.createElement('style')
      style.textContent = css
      document.head.append(style)
    }, { once: true })
  }, shell.replace('env(safe-area-inset-bottom, 0px)', '34px'))
  await onboard(page, 'chat')
  const frame = page.locator('[data-sidebar-drawer]')
  await expect(frame).toHaveCSS('padding-bottom', '26px')
  await expect(frame.locator('[data-sidebar-mask] + div')).toHaveCSS('padding-bottom', '26px')
  await expect(frame.locator('[data-shell-overlay]')).toHaveCSS('bottom', '26px')
  await page.setViewportSize({ width: 776, height: 420 })
  await expect(frame).toBeVisible()
  await expect(frame).toHaveCSS('padding-bottom', '0px')
  await page.getByRole('button', { name: '打开右侧边栏', exact: true }).tap()
  await expect(page.locator('[data-sidebar-right-open]')).toHaveAttribute('data-sidebar-right-panel', 'fullscreen')
  await page.getByRole('button', { name: '收起右侧边栏', exact: true }).tap()
  const input = page.locator('[data-composer-input]')
  await input.tap()
  await page.keyboard.type('draft')
  for (const [width, height] of [[776, 128], [680, 100], [390, 844]]) {
    await page.setViewportSize({ width, height })
    await expect(input).toBeInViewport({ ratio: 1 })
    await expect(page.getByRole('button', { name: '发送消息' })).toBeInViewport({ ratio: 1 })
    await expect(input).toContainText('draft')
  }
})

test('chrome-only Office PDF recovers after a worker crash', async ({ page }) => {
  await onboard(page)
  // The Office sub-worker is created by the Host, outside Playwright's page routing.
  const host = page.workers().find(w => new URL(w.url()).pathname.endsWith('/dsh-browser/worker.js'))
  await host!.evaluate(() => {
    globalThis.Worker = class extends Worker {
      constructor(url: string | URL, opts?: WorkerOptions) {
        super(opts?.name === 'dsh-office-wasm' ? './missing-office-worker.js' : url, opts)
      }
    }
  })
  const result = await page.evaluate(async items => {
    const api = (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__
    await api.importFiles(items.map(i => ({ path: i.path, bytes: Uint8Array.from(atob(i.b64), c => c.charCodeAt(0)) })))
    return await api.vmExec('sh', ['-ec', 'cd /workspaces/default && dsoffice convert --input deck.pptx --output deck.pdf && pdftotext deck.pdf -'])
  }, await officeFixtures())
  expect(result.exitCode, result.stderr).toBe(0)
  expect(result.stdout).toContain('"backend":"reamkit"')
  expect(result.stdout).toContain('第一条要点')
})

test('Files opens browser workspace code in the read-only viewer', { tag: '@sandbox' }, async ({ page }) => {
  await onboard(page)
  await page.evaluate(() => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.importFiles([
    { path: 'example.ts', bytes: new TextEncoder().encode('export const answer = 42') },
  ]))
  await selectDefaultWorkspace(page)
  await openWorkspaceFiles(page)
  await page.getByRole('button', { name: 'example.ts', exact: true }).click()
  const editor = page.locator('[data-code-viewer] .cm-content')
  await expect(editor).toContainText('export const answer = 42')
  await expect(editor).toHaveAttribute('contenteditable', 'false')
})

test('SSH opens the account shell directly from the right sidebar', async ({ page }) => {
  const server = await startMockRemoteHost()
  const relay = await startLoopbackWispServer()
  const assets: string[] = []
  page.on('request', request => { if (/alpine-core|unkernel/.test(request.url())) assets.push(request.url()) })
  try {
    await onboard(page, 'chat')
    await selectSshDemo(page, relay.url, server.info)
    const open = page.getByRole('button', { name: '打开右侧边栏', exact: true })
    const guide = page.locator('[data-sidebar-right-guide-entry="terminal"]')
    await open.or(guide).first().waitFor()
    if (await open.isVisible()) await open.click()
    await guide.locator('button[aria-haspopup="menu"]').click()
    await page.getByRole('menuitem', { name: 'SSH', exact: true }).click()
    await expect(page.locator('.xterm-rows')).toContainText('PTY-ready')
    expect(assets).toEqual([])
  } finally {
    server.close()
    await relay.close()
  }
})

test('Files panel updates for guest files and symlinks', async ({ page, browserName }) => {
  if (browserName === 'chromium') await mockModel(page, [[{ type: 'text', text: 'ready' }]])
  await onboard(page)
  await send(page, 'hi')
  await openWorkspaceFiles(page)
  await page.locator('[data-files-path]').first().waitFor({ timeout: 15_000 })
  const result = await page.evaluate(() => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.vmExec(
    'sh', ['-ec', 'printf Linux > /workspaces/default/live-vm.txt && ln -s live-vm.txt /workspaces/default/live-link && ln -s missing /workspaces/default/broken-link'],
  ))
  expect(result.exitCode, result.stderr).toBe(0)
  await expect(page.locator('[data-files-path="/workspaces/default/live-vm.txt"]')).toBeVisible()
  await expect(page.locator('[data-files-path="/workspaces/default/live-link"]')).toBeVisible()
  await expect(page.locator('[data-files-path="/workspaces/default/broken-link"]')).toBeVisible()

  if (browserName === 'webkit') return
  await page.locator('[data-files-path]').first().click({ button: 'right' })
  await page.getByText('下载为 ZIP').waitFor({ timeout: 10_000 })
  await expect(page.getByText('在文件夹显示')).toHaveCount(0)
  const download = page.waitForEvent('download')
  await page.getByText('下载为 ZIP').click()
  expect((await download).suggestedFilename()).toBe('default.zip')
  await page.locator('[data-files-path]').first().click({ button: 'right' })
  const chooser = page.waitForEvent('filechooser')
  await page.getByText('上传文件到此处').click()
  const file = join(mkdtempSync(join(tmpdir(), 'dsh-e2e-')), 'menu.txt')
  writeFileSync(file, 'via menu\n')
  await (await chooser).setFiles(file)
  await expect.poll(() => readText(page, '/workspaces/default/menu.txt')).toBe('via menu\n')
})

test('Agent preset settings persist the new task default independently of a one-off selection', async ({ page, browserName }) => {
  test.setTimeout(100_000)
  const openPresets = async () => {
    if (browserName === 'webkit') await page.getByRole('button', { name: '打开侧边栏' }).last().click()
    await page.getByText('更多').last().click()
    await page.getByText('设置', { exact: true }).click()
    await page.getByRole('button', { name: 'Agent 预设', exact: true }).click()
  }
  const preset = (id: string) => page.locator(`[data-agent-preset-id="${id}"] button[aria-pressed]`)
  if (browserName === 'chromium') await mockModel(page, [[{ type: 'text', text: 'One-off Chat reply' }]])
  await onboard(page, 'chat')
  await openPresets()
  await expect(preset('chat')).toHaveAttribute('aria-pressed', 'true')
  await preset('standard').click()
  await expect(preset('standard')).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  if (browserName === 'webkit') await page.getByRole('button', { name: '收起侧边栏' }).first().click()
  const standard = page.getByRole('button', { name: '标准模式', exact: true }).first()
  await expect(standard).toBeVisible()
  await standard.click()
  await page.getByText('聊天模式', { exact: true }).last().click()
  await expect(page.getByRole('button', { name: '聊天模式', exact: true }).first()).toBeVisible()
  // Only Chromium routes Worker requests to the mock model.
  const reply = page.getByText('One-off Chat reply', { exact: true }).first()
  if (browserName === 'chromium') {
    await send(page, 'one-off')
    await expect(reply).toBeVisible()
  }
  await page.evaluate(() => (window as unknown as BrowserApiWindow).__DSH_BROWSER__.flush())
  await page.reload()
  await page.locator('[data-composer-input]').waitFor()
  if (browserName === 'chromium') {
    await expect(reply).toBeVisible()
    await page.getByText('新会话', { exact: true }).first().click()
    await expect(standard).toBeVisible()
  }
  await openPresets()
  await expect(preset('standard')).toHaveAttribute('aria-pressed', 'true')
  await preset('chat').click()
  await expect(preset('chat')).toHaveAttribute('aria-pressed', 'true')
})

async function openDataSettings(page: Page) {
  await page.getByText('更多').last().click()
  await page.getByText('设置', { exact: true }).click()
  await page.getByRole('button', { name: '数据', exact: true }).click()
}

async function downloadWorkspace(page: Page, name: string) {
  const [result] = await Promise.all([
    page.waitForEvent('download', { timeout: 10_000 }),
    page.getByRole('button', { name: '导出', exact: true }).click(),
  ])
  expect(result.suggestedFilename()).toBe(`${name}.zip`)
  return readFileSync(await result.path())
}

test('settings', async ({ page, browserName }) => {
  test.setTimeout(120_000)
  await onboard(page)
  if (browserName === 'webkit') await page.getByRole('button', { name: '打开侧边栏' }).last().click()
  await page.getByText('更多').last().click()
  await page.getByText('设置', { exact: true }).click()
  const section = (name: string) => page.getByRole('button', { name, exact: true })
  const group = (name: string) => page.getByRole('region', { name, exact: true })
  await expect(group('版本与更新')).toContainText('DSH Anywhere')
  await expect(section('DSH Anywhere')).toHaveCount(0)
  await expect(group('数据管理')).toHaveCount(0)
  await expect(page.getByText('导入 DeepSeek 会话', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('switch', { name: /Session Log/ })).toHaveCount(0)
  await section('数据').click()
  const data = group('数据管理')
  const upload = data.getByRole('switch', { name: /Session Log/ })
  await expect(upload).toBeEnabled()
  const checked = await upload.isChecked()
  await upload.click()
  await expect(upload).toBeChecked({ checked: !checked })
  await data.getByRole('button', { name: '导入', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '导入 DeepSeek 会话' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden()
  await section('网络').click()
  await expect(group('公网出口')).toContainText('Wisp 代理服务器')
  for (const name of ['组网', '远程主机', 'Linux 沙箱', '数据管理']) await expect(group(name)).toHaveCount(0)
  await section('主机').click()
  for (const name of ['远程主机', 'Linux 沙箱']) await expect(group(name)).toBeVisible()
  for (const name of ['公网出口', '组网', '数据管理']) await expect(group(name)).toHaveCount(0)
  await section('数据').click()
  await expect(upload).toBeChecked({ checked: !checked })
  await expect(group('工作区与存储')).toBeVisible()
  await expect(group('Linux 沙箱')).toHaveCount(0)
  await expect(group('组网')).toHaveCount(0)
  for (const text of ['上传工作区', '导出工作区', '浏览器数据']) {
    await page.getByText(text, { exact: true }).first().waitFor()
  }
  const zip = await downloadWorkspace(page, '默认')
  await uploadArchive(page, 'uploaded.zip', zip)
  await page.getByText('已创建工作区 uploaded').waitFor()
  expect(await readText(page, '/workspaces/uploaded/README.md')).toContain('/workspaces/default')
})

async function uploadArchive(page: Page, name: string, buffer: Buffer) {
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: '上传', exact: true }).click()
  await (await chooser).setFiles({ name, mimeType: 'application/zip', buffer })
}

async function workspaceFolders(page: Page, title: string) {
  const doc = JSON.parse((await readText(page, '/root/.dsh/storages/workspace.json')) ?? '{}')
  const workspace = Object.values<{ title: string; defaultEnvironmentId: string }>(doc.tables.workspaces)
    .find(item => item.title === title)
  return workspace && doc.tables.environments[workspace.defaultEnvironmentId].resources.map((r: { path: string }) => r.path)
}

test('workspace ZIP imports top-level projects and round-trips all workspaces without overwriting', async ({ page, browserName }) => {
  test.setTimeout(100_000)
  await onboard(page, 'chat')
  if (browserName === 'webkit') await page.getByRole('button', { name: '打开侧边栏' }).last().click()
  await openDataSettings(page)
  await uploadArchive(page, 'projects.zip', Buffer.from(zipSync({
    'docs/hello.txt': new TextEncoder().encode('hi'), 'empty/': new Uint8Array(),
  })))
  await page.getByRole('button', { name: '每个文件夹创建一个工作区' }).click()
  await page.getByText('已创建工作区 docs、empty').waitFor()
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: '导出全部' }).click()
  const archive = readFileSync(await (await download).path())
  const entries = unzipSync(archive)
  expect(Object.keys(entries).sort()).toEqual(['.dsh-workspaces.json', 'default/README.md', 'docs/hello.txt', 'empty/'])
  await uploadArchive(page, 'projects.zip', archive)
  await page.getByText(/已创建工作区 .*默认-2/).waitFor()
  await uploadArchive(page, 'shared.zip', Buffer.from(zipSync({
    'main/': new Uint8Array(),
    '.dsh-workspaces.json': new TextEncoder().encode(JSON.stringify([
      { title: 'A', folders: ['main'] }, { title: 'B', folders: ['main'] },
    ])),
  })))
  await page.getByText('已创建工作区 A、B').waitFor()
  await page.reload()
  await page.locator('[data-composer-input]').waitFor()
  for (const name of ['A', 'B']) expect(await workspaceFolders(page, name)).toEqual(['/workspaces/shared/main'])
  expect(await workspaceFolders(page, 'empty-2')).toEqual(['/workspaces/projects-2/empty'])
  expect(await workspaceFolders(page, 'docs')).toEqual(['/workspaces/projects/docs'])
  expect(await workspaceFolders(page, 'docs-2')).toEqual(['/workspaces/projects-2/docs'])
  expect(await readText(page, '/workspaces/projects-2/docs/hello.txt')).toBe('hi')
  expect(await workspaceFolders(page, '默认-2')).toEqual(['/workspaces/projects-2/default'])
})

test('encrypted DSH backup restores the profile only after password confirmation', async ({ page, browserName }) => {
  test.setTimeout(130_000)
  const password = 'disposable backup password'
  const openStorage = async () => {
    if (browserName === 'webkit') await page.getByRole('button', { name: '打开侧边栏' }).last().click()
    await openDataSettings(page)
  }
  const marker = '/workspaces/default/backup-marker.txt'
  if (browserName === 'chromium') await mockModel(page, [[{ type: 'text', text: 'saved response' }]])
  await onboard(page, 'chat')
  if (browserName === 'chromium') {
    await send(page, 'saved question')
    await expect(page.getByText('saved response', { exact: true }).first()).toBeVisible()
    await expect(page.getByRole('treeitem', { name: /^Title/ })).toBeVisible()
  }
  await page.evaluate(path => (window as unknown as BrowserApiWindow).__DSH_BROWSER__.writeFile(
    path, new TextEncoder().encode('saved file'),
  ), marker)
  await openStorage()
  await page.getByRole('button', { name: '备份', exact: true }).click()
  const backup = page.getByRole('dialog', { name: '备份 DSH 数据' })
  await backup.getByLabel('备份密码').fill(password)
  const save = backup.getByRole('button', { name: '下载加密备份' })
  await expect(save).toBeDisabled()
  await backup.getByLabel('确认密码').fill(password)
  const download = page.waitForEvent('download')
  await save.click()
  const file = await download
  const buffer = readFileSync(await file.path())
  expect(Object.keys(unzipSync(buffer))).toEqual(['dsh-backup-v1.enc'])
  await page.evaluate(() => (window as unknown as BrowserApiWindow).__DSH_BROWSER__.resetStorage())
  await page.reload()
  await finishOnboarding(page, 'sk-test-1111111111111111')
  await openStorage()
  if (browserName === 'chromium') {
    const chooser = page.waitForEvent('filechooser')
    await page.getByRole('button', { name: '恢复', exact: true }).click()
    await (await chooser).setFiles({ name: file.suggestedFilename(), mimeType: 'application/zip', buffer })
  } else await uploadArchive(page, file.suggestedFilename(), buffer)
  const restore = page.getByRole('dialog', { name: '恢复 DSH 数据' })
  const replace = restore.getByRole('button', { name: '替换并重新加载' })
  await restore.getByLabel('备份密码').fill('wrong password')
  await replace.click()
  await expect(restore.getByRole('alert')).toContainText('密码错误')
  expect(await readText(page, marker)).toBeNull()
  const hasKey = (key: string) => page.evaluate(async text => {
    const bytes = await (window as unknown as BrowserApiWindow).__DSH_BROWSER__.readFile('/root/.dsh/.credentials.yaml')
    return bytes !== null && new TextDecoder().decode(bytes).includes(text)
  }, key)
  expect(await hasKey('sk-test-1111111111111111')).toBe(true)
  await restore.getByLabel('备份密码').fill(password)
  await Promise.all([page.waitForEvent('domcontentloaded'), replace.click()])
  await page.locator('[data-composer-input]').waitFor()
  expect(await readText(page, marker)).toBe('saved file')
  expect(await hasKey('sk-test-0000000000000000')).toBe(true)
  if (browserName === 'chromium') {
    await page.getByRole('treeitem', { name: /^Title/ }).click()
    await expect(page.getByText('saved response', { exact: true }).first()).toBeVisible()
  }
})

async function defaultWorkspaceFolders(page: Page) {
  const doc = JSON.parse((await readText(page, '/root/.dsh/storages/workspace.json')) ?? '{}')
  expect(doc.unit).toEqual({ name: 'workspace', version: 3 })
  const workspace = doc.tables.workspaces[doc.global.defaultWorkspaceId]
  return doc.tables.environments[workspace.defaultEnvironmentId].resources
}

test('defaultWorkspace', async ({ page }) => {
  await onboard(page)
  expect(await readText(page, '/workspaces/default/README.md')).toContain('/workspaces/default')
  expect(await defaultWorkspaceFolders(page)).toEqual([{ kind: 'dir', path: '/workspaces/default' }])
})

test('chrome-only: a workspace keeps its main folder and exports both folders in one click', { tag: '@sandbox' }, async ({ page }) => {
  await onboard(page)
  await page.evaluate(async () => {
    const api = (window as unknown as BrowserApiWindow).__DSH_BROWSER__
    for (const folder of ['default', 'notes', 'unrelated']) {
      await api.writeFile(`/workspaces/${folder}/hello.txt`, new TextEncoder().encode(folder))
    }
  })
  const row = page.locator('[data-row-key^="workspace:"]').filter({ hasText: '默认' })
  await row.hover()
  await row.getByRole('button', { name: '工作区“默认”的操作' }).click()
  await page.getByRole('menuitem', { name: '编辑工作区…' }).click()
  const dialog = page.getByRole('dialog', { name: '编辑工作区' })
  await dialog.getByRole('button', { name: '添加文件夹' }).click()
  const picker = page.getByRole('dialog', { name: '选择文件夹' })
  await picker.getByText('notes', { exact: true }).click()
  await picker.getByRole('button', { name: '打开', exact: true }).click()
  await page.getByRole('button', { name: '下载并继续' }).click()
  await expect(dialog.locator('[data-project-folder]')).toHaveCount(2)
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toBeHidden()
  await page.reload()
  await page.locator('[data-composer-input]').waitFor()
  expect(await defaultWorkspaceFolders(page)).toEqual([
    { kind: 'dir', path: '/workspaces/default' },
    { kind: 'dir', path: '/workspaces/notes' },
  ])
  await openDataSettings(page)
  const zip = await downloadWorkspace(page, '默认')
  const entries = unzipSync(zip)
  expect(Object.keys(entries).sort()).toEqual(['.dsh-workspaces.json', 'default/README.md', 'default/hello.txt', 'notes/hello.txt'])
  for (const folder of ['default', 'notes']) {
    expect(new TextDecoder().decode(entries[`${folder}/hello.txt`])).toBe(folder)
  }
  await uploadArchive(page, 'copy.zip', zip)
  await expect.poll(() => workspaceFolders(page, '默认-2')).toEqual(['/workspaces/copy/default', '/workspaces/copy/notes'])
})

test('persistence', async ({ page }) => {
  await onboard(page)
  await page.evaluate(() => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.importFiles([
    { path: 'keep.txt', bytes: new TextEncoder().encode('kept\n') },
  ]))
  await page.reload()
  await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })
  expect(await readText(page, '/workspaces/default/keep.txt')).toBe('kept\n')
  await page.waitForTimeout(3000)
  await expect(page.getByRole('button', { name: '添加 API Key' })).toHaveCount(0)
})

// ── Chrome-only scenarios (Worker fetch routing / desktop UI / live relay) ───
test.describe('chrome-only', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'WebKit does not route Worker fetches through page.route')

  async function announceUpdate(page: Page) {
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
    await page.evaluate(() => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', {
      source: navigator.serviceWorker.controller, data: { type: 'dsh:build', build: '222222222222' },
    })))
  }

  test('dsh-get progress follows packages and runtimes without hiding shell output', async ({ page }) => {
    test.setTimeout(100_000)
    const pack = Promise.withResolvers<void>()
    const wasm = Promise.withResolvers<void>()
    const officeData = Promise.withResolvers<void>()
    const fail = Promise.withResolvers<void>()
    await page.route(/\/poppler-utils\..*\.tar\.gz/, async route => {
      await pack.promise
      await route.continue()
    })
    await page.route(/\/ffmpeg-core\..*\.wasm/, async route => {
      await wasm.promise
      await route.continue()
    })
    await page.route(/\/libreoffice\..*\.data\.gz/, async route => {
      await officeData.promise
      await route.continue()
    })
    await page.route(/\/python\.[a-f0-9]+\.tar\.gz/, async route => {
      await fail.promise
      await route.fulfill({ status: 503, body: 'unavailable' })
    })
    await onboard(page)
    const run = (command: string) => page.evaluate(command =>
      (window as unknown as BrowserApiWindow).__DSH_BROWSER__.vmExec('sh', ['-c', command]), command)
    const list = await run('dsh-get --list')
    expect(list.stdout, list.stderr).toContain('poppler-utils')
    expect(list.stdout).toMatch(/\bedge\s+[\d.]+ MB\s+\(host runtime cache\)/)
    const download = run('dsh-get poppler-utils ffmpeg office edge')
    const meter = page.getByRole('progressbar')
    try {
      const pkg = page.locator('[data-slot="sidebar.footer.action"]').getByRole('progressbar', { name: /poppler-utils/ })
      await expect(pkg).toHaveAttribute('aria-valuenow', '0', { timeout: 5000 })
      await expect(pkg).toHaveAttribute('aria-valuetext', /MB/)
      await announceUpdate(page)
      await page.setViewportSize({ width: 390, height: 740 })
      await expect(page.locator('[data-composer-seat]').getByRole('progressbar', { name: /poppler-utils/ })).toBeVisible()
      await expect(meter).toHaveCount(1)
      pack.resolve()
      const runtime = page.getByRole('progressbar', { name: /ffmpeg/i })
      await expect(runtime).toBeVisible()
      await expect(runtime).toHaveAttribute('aria-valuetext', /%, [\d.]*[1-9].* \/ [\d.]+ MB/)
      wasm.resolve()
      const office = page.getByRole('progressbar', { name: /office/i })
      await expect(office).toHaveAttribute('aria-valuenow', /^[1-9]\d?$/, { timeout: 15_000 })
      await expect(page.getByRole('region', { name: '有新版本可用' })).toHaveCount(0)
    } finally {
      pack.resolve()
      wasm.resolve()
      officeData.resolve()
    }
    const result = await download
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.stderr).toContain('Downloaded poppler-utils')
    expect(result.stderr).toContain('Cached ffmpeg')
    expect(result.stderr).toContain('Cached office')
    expect(result.stderr).toContain('Cached edge')
    await expect(meter).toHaveCount(0)
    await expect(page.getByRole('region', { name: '有新版本可用' })).toBeVisible()
    expect((await run('dsh-get poppler-utils')).stderr).toContain('already installed')
    const automatic = run('python3 --version')
    try {
      await expect(page.getByRole('progressbar', { name: /python/ })).toBeVisible()
    } finally { fail.resolve() }
    expect((await automatic).stderr).toContain('HTTP 503')
    await expect(meter).toHaveCount(0)
  })

  test('first use of ffprobe shows runtime progress and clears it after failure or success', async ({ page }) => {
    test.setTimeout(90_000)
    const failure = Promise.withResolvers<void>()
    const success = Promise.withResolvers<void>()
    let attempts = 0
    await page.route(/\/ffmpeg-core\..*\.wasm/, async route => {
      if (++attempts === 1) {
        await failure.promise
        return route.fulfill({ status: 503, body: 'unavailable' })
      }
      await success.promise
      return route.continue()
    })
    await onboard(page)
    const run = () => page.evaluate(() =>
      (window as unknown as BrowserApiWindow).__DSH_BROWSER__.vmExec('sh', ['-c', 'ffprobe -version']))
    const runtime = page.getByRole('progressbar', { name: /ffmpeg/i })
    const failed = run()
    try {
      await expect(runtime).toBeVisible({ timeout: 12_000 })
    } finally { failure.resolve() }
    expect((await failed).exitCode).not.toBe(0)
    await expect(runtime).toHaveCount(0)
    const retry = run()
    try {
      await expect(runtime).toBeVisible()
    } finally { success.resolve() }
    const result = await retry
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.stderr).toContain('Fetching FFmpeg runtime')
    await expect(runtime).toHaveCount(0)
  })

  test('Linux download moves from the dialog to the sidebar and compact composer', async ({ page }) => {
    const download = Promise.withResolvers<void>()
    await page.route(/\/alpine-core\..*\.erofs/, async route => {
      await download.promise
      await route.continue()
    })
    await onboard(page)
    const chooser = page.getByRole('button', { name: '选择工作区', exact: true })
    await chooser.click()
    await page.getByRole('menuitem', { name: '默认', exact: true }).click()
    await page.getByRole('button', { name: '下载并继续' }).click()
    const meter = page.getByRole('progressbar', { name: '正在准备本地 Linux' })
    const dialog = page.getByRole('dialog').filter({ has: meter })
    const notice = page.getByRole('region', { name: '有新版本可用' })
    try {
      await expect(dialog).toContainText(/\d+\.\d \/ \d+\.\d MB/)
      await expect(meter).toHaveCount(1)
      await expect.poll(async () => Number(await meter.getAttribute('aria-valuenow'))).toBeGreaterThan(0)
      await page.setViewportSize({ width: 390, height: 740 })
      await expect(page.locator('[data-sidebar-collapsed]')).toBeVisible()
      // The modal hides the rest of the page from accessibility APIs, even if a second meter is drawn.
      await expect(page.locator('[role="progressbar"]:visible')).toHaveCount(1)
      await dialog.getByRole('button', { name: '在后台下载' }).click()
      await page.setViewportSize({ width: 1280, height: 800 })
      await expect(page.locator('[data-slot="sidebar.footer.action"]').getByRole('progressbar')).toBeVisible()
      await announceUpdate(page)
      await page.setViewportSize({ width: 390, height: 740 })
      await expect(page.locator('[data-composer-seat]').getByRole('progressbar')).toBeVisible()
      await expect(meter).toHaveCount(1)
      await expect(notice).toHaveCount(0)
    } finally {
      download.resolve()
    }
    await expect(meter).toHaveCount(0)
    await expect(chooser).toBeVisible()
    await expect(notice).toBeVisible()
  })

  test('PWA asks before interrupting a turn from the sidebar notice and settings', async ({ page }) => {
    await mockModel(page, [[{ type: 'text', text: 'finished after cancel' }]])
    const started = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<void>()
    await page.route('https://api.deepseek.com/**/messages', async route => {
      if (route.request().postDataJSON()?.tools?.length) {
        started.resolve()
        await reply.promise
      }
      await route.fallback()
    })
    await onboard(page, 'chat')
    await send(page, 'keep this running')
    await started.promise
    await announceUpdate(page)
    const notice = page.getByRole('region', { name: '有新版本可用' })
    const prompt = page.getByRole('dialog', { name: '中断任务并重载？' })
    try {
      await expect(page.locator('[data-slot="sidebar.footer.action"]').locator(notice)).toBeVisible()
      await expect(notice).toHaveCount(1)
      await notice.getByRole('button', { name: '立即重载' }).click()
      await expect(prompt).toContainText('1 个会话')
      await prompt.getByRole('button', { name: '取消' }).click()
      await notice.getByRole('button', { name: '稍后' }).click()
      await page.getByText('更多').last().click()
      await page.getByText('设置', { exact: true }).click()
      const updates = page.getByRole('region', { name: '版本与更新' })
      await updates.getByRole('button', { name: '立即重载' }).click()
      await expect(prompt.getByRole('button', { name: '仍要重载' })).toBeVisible()
    } finally {
      reply.resolve()
    }
    await expect(prompt).toBeHidden()
    await page.keyboard.press('Escape')
    await expect(page.getByText('finished after cancel', { exact: true }).first()).toBeVisible()
  })

  test('Chat only works without JSPI and remembers the choice on reload', { tag: '@chat-only' }, async ({ context, page }) => {
    // Modern CI browsers have JSPI. Leave older engines with no JSPI untouched.
    await page.addInitScript(() => {
      if (!('promising' in WebAssembly)) return
      Reflect.deleteProperty(WebAssembly, 'promising')
      Object.defineProperty(navigator, 'userAgentData', { value: { brands: [{ brand: 'Chromium', version: '126' }] } })
    })
    const assets: string[] = []
    context.on('request', req => {
      if (/\/(?:unkernel\.|alpine-core\.|easytier\.|(?:easytier|unkernel)-worker\.js)/.test(req.url())) assets.push(req.url())
    })
    await mockModel(page, [[{ type: 'text', text: 'chat-answer-1' }], [{ type: 'text', text: 'chat-answer-2' }]])
    await page.goto('/')
    const dialog = page.getByRole('dialog', { name: '浏览器过旧' })
    await expect(dialog).toContainText('WebAssembly JSPI')
    await dialog.getByRole('button', { name: '仅聊天' }).click()
    await finishOnboarding(page)
    await expect(page.getByRole('button', { name: '聊天模式' }).first()).toBeVisible()
    await send(page, 'chat-question-1')
    const answer = page.getByText('chat-answer-1', { exact: true }).first()
    await expect(answer).toBeVisible()
    await page.reload()
    await expect(answer).toBeVisible()
    await expect(dialog).toHaveCount(0)
    await send(page, 'chat-question-2')
    await expect(page.getByText('chat-answer-2', { exact: true }).first()).toBeVisible()
    await openDataSettings(page)
    expect(Object.keys(unzipSync(await downloadWorkspace(page, '默认')))).toContain('README.md')
    const vm = await page.evaluate(() => (window as unknown as BrowserApiWindow).__DSH_BROWSER__.vmStatus())
    expect(vm.running).toBe(false)
    expect(assets).toEqual([])
  })

  test('default Chat sends two turns, restores history and opens settings without optional runtimes', async ({ context, page }) => {
    const optional: string[] = []
    context.on('request', req => {
      const path = new URL(req.url()).pathname
      if (/\/(?:unkernel\.|alpine-core\.|epoxy\.wasm|python[.-]|ssh\.|tailscale\.|easytier\.|(?:tailscale|easytier|remote|unkernel)-worker\.js)/.test(path)) optional.push(path)
    })
    await mockModel(page, [[{ type: 'text', text: 'chat-answer-1' }], [{ type: 'text', text: 'chat-answer-2' }]])
    await onboard(page, 'chat')
    await expect(page.getByRole('button', { name: '聊天模式' }).first()).toBeVisible()
    for (const n of [1, 2]) {
      await send(page, 'chat-question-' + n)
      await expect(page.getByText('chat-answer-' + n, { exact: true }).first()).toBeVisible()
    }
    await page.reload()
    await expect(page.getByText('chat-answer-2', { exact: true }).first()).toBeVisible()
    await page.getByText('更多').last().click()
    await page.getByText('设置', { exact: true }).click()
    await page.getByRole('button', { name: '主机', exact: true }).click()
    const linux = page.getByRole('region', { name: 'Linux 沙箱' })
    await expect(linux).toContainText('按需下载')
    await expect(linux.getByRole('switch')).toHaveCount(0)
    expect(optional).toEqual([])
  })

  test('Chat uses the selected model and generates a title with the auxiliary model', { tag: '@models' }, async ({ page }) => {
    await mockModel(page, [[{ type: 'text', text: 'model-answer' }]])
    await onboard(page, 'chat')
    await page.getByRole('button', { name: /选择模型，当前/ }).click()
    await page.getByRole('menuitem', { name: /^模型 / }).click()
    await page.getByText('deepseek-v4-pro', { exact: true }).click()
    await page.keyboard.press('Escape')
    const main = page.waitForRequest(req => req.url().includes('/messages') && req.postDataJSON()?.tools?.length > 0)
    const title = page.waitForRequest(req => req.url().includes('/messages') && !req.postDataJSON()?.tools?.length)
    await send(page, 'Check selected model')
    await expect(page.getByText('model-answer', { exact: true }).first()).toBeVisible()
    expect((await main).postDataJSON().model).toBe('deepseek-v4-pro')
    expect((await title).postDataJSON().model).toBe('deepseek-flash')
    await expect(page.getByRole('treeitem', { name: /^Title/ }).first()).toBeVisible()
  })

  test('a started Chat has no Agent task shortcut and a new session still offers Standard', async ({ page }) => {
    await mockModel(page, [[{ type: 'text', text: 'chat response' }]])
    await onboard(page, 'chat')
    const permissions = page.getByRole('button', { name: /工作区内修改|仅可查看|完全权限/ })
    await expect(permissions).toHaveCount(0)
    await send(page, 'hello')
    await expect(page.getByText('chat response', { exact: true }).first()).toBeVisible()
    await expect(page.getByRole('button', { name: '新建 Agent 任务', exact: true })).toHaveCount(0)
    await page.getByText('新会话', { exact: true }).first().click()
    await selectStandard(page)
    await expect(permissions.first()).toBeVisible()
    await expect(page.locator('[data-composer-input]')).toBeEmpty()
  })

  test('turn', async ({ page }) => {
    const results = await mockModel(page, [[{ type: 'text', text: 'Hello from mock' }]])
    await onboard(page)
    await send(page, 'hello')
    await page.getByText('Hello from mock').first().waitFor({ timeout: 20_000 })
    expect(results).toHaveLength(0)
  })

  for (const existing of [false, true]) test(`default Chat never replays an interrupted main POST (existing profile: ${existing})`, async ({ page }) => {
    const received: string[] = []
    const server = createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] ?? '*')
      if (req.method !== 'POST') return res.end('{}')
      let body = ''
      req.setEncoding('utf8')
      req.on('data', data => { body += data })
      req.on('end', () => {
        if (JSON.parse(body).tools?.length) received.push(createHash('sha256').update(body).digest('hex'))
        req.socket.destroy()
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const port = (server.address() as { port: number }).port
      if (existing) {
        await page.goto('/')
        await page.waitForFunction(() => '__ModuleLoader__' in window)
        await page.evaluate(async () => {
          const api = (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__
          await api.writeFile('/root/.dsh/profiles/web/cordis.patch.yml', new TextEncoder().encode('[]\n'))
        })
      }
      await mockModel(page, [[{ type: 'text', text: 'aux' }]])
      await onboard(page, 'chat')
      await page.getByText('更多').last().click()
      await page.getByText('设置', { exact: true }).click()
      await page.getByText('模型', { exact: true }).first().click()
      await page.getByRole('button', { name: '编辑 DeepSeek API (deepseek-official)' }).click()
      await page.getByRole('button', { name: '高级设置' }).click()
      await page.getByLabel('API 地址').fill(`http://127.0.0.1:${port}/anthropic`)
      await page.getByRole('button', { name: '保存' }).click()
      await page.getByText('已保存 DeepSeek API (deepseek-official)。').waitFor()
      await page.reload()
      await page.locator('[data-composer-input]').waitFor()
      await expect(page.getByRole('button', { name: '聊天模式' }).first()).toBeVisible()
      await send(page, 'ambiguous delivery')
      await expect.poll(() => received.length).toBeGreaterThan(0)
      await page.waitForTimeout(20_000)
      expect(received).toHaveLength(1)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  for (const host of ['local', 'SSH']) test(`subagent navigation in ${host} workspaces`, async ({ page }) => {
    const server = host === 'SSH' ? await startMockRemoteHost() : undefined
    const relay = server && await startLoopbackWispServer()
    try {
      await mockModel(page, [
        [{ type: 'tool_use', id: 'child', name: 'subagent', input: { description: 'Check example text', prompt: 'Inspect this example' } }],
        [{ type: 'text', text: 'Inspection complete' }],
      ])
      await onboard(page, 'chat')
      if (server && relay) await selectSshDemo(page, relay.url, server.info)
      else await selectStandard(page)
      const modelRequest = page.waitForRequest(req => req.url().includes('/messages') && req.postDataJSON()?.tools?.length > 0)
      await send(page, 'Delegate the inspection')
      expect((await modelRequest).postData()?.includes('apk add <package>')).toBe(host === 'local')
      const toggle = page.locator('[data-session-panel-toggle]')
      await expect(toggle).toBeVisible()
      if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
      const row = page.locator('[data-activity-row]').filter({ hasText: 'Check example text' })
      await expect(row).toBeVisible()
      const environment = page.locator('[data-session-panel-section="environment"]')
      const aside = row.locator('[data-subagent-open-aside]')
      if (host === 'SSH') {
        await expect(environment).toContainText('SSH Demo')
        await expect(environment).toContainText('/srv/demo project')
        await expect(environment).not.toContainText('ssh-workspaces')
        await expect(environment.locator('[data-session-panel-project]')).toHaveCount(0)
        await environment.getByRole('button', { name: '复制远程目录' }).click()
        await expect(environment.getByRole('button', { name: '已复制' })).toBeVisible()
      } else {
        await expect(environment.locator('[data-session-panel-project]')).toContainText('default')
      }
      await aside.click()
      await expect(page.locator('[data-sidebar-chat]')).toContainText('Inspection complete')
      await expect(page.locator('[data-message-bubble]').getByText('Delegate the inspection', { exact: true })).toBeVisible()
      if (host === 'SSH') {
        if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
        await row.getByText('Check example text', { exact: true }).click()
        await expect(page.getByRole('button', { name: /切换子智能体/ })).toBeVisible()
      }
    } finally {
      server?.close()
      await relay?.close()
    }
  })

  for (const decision of ['continue', 'dismiss']) test(`interrupted SSH task waits for a decision: ${decision}`, async ({ page }) => {
    const server = await startMockRemoteHost()
    const relay = await startLoopbackWispServer()
    try {
      const calls: string[][] = []
      const results = await mockModel(page, [
        [{ type: 'tool_use', id: 'before', name: 'bash', input: { command: 'wait-for-close' } }],
        [{ type: 'tool_use', id: 'after', name: 'bash', input: { command: 'pwd -P' } }],
        [{ type: 'text', text: 'resumed on SSH' }],
      ], calls)
      await onboard(page, 'chat')
      await selectSshDemo(page, relay.url, server.info)
      const started = page.waitForEvent('worker', w => w.url().includes('remote-worker'))
      await send(page, 'inspect the remote workspace')
      await started
      const flush = () => page.evaluate(() => (window as unknown as BrowserApiWindow).__DSH_BROWSER__.flush())
      if (decision === 'continue') {
        // Simulate a tab open longer than the settle interval, when upstream would auto-send.
        const path = '/root/.dsh/storages/session_auto_resume.json'
        const state = JSON.parse((await readText(page, path))!) as { global: { settled: boolean } }
        state.global.settled = true
        await page.evaluate(({ path, state }) => (window as unknown as BrowserApiWindow).__DSH_BROWSER__
          .writeFile(path, new TextEncoder().encode(JSON.stringify(state))), { path, state })
      }
      await flush()
      await page.reload()
      const recovery = page.getByRole('region', { name: '会话恢复' })
      await expect(recovery).toContainText('可能产生费用')
      await expect(page.getByRole('dialog', { name: '允许远程命令？' })).toHaveCount(0)
      expect(calls).toHaveLength(1)
      if (decision === 'dismiss') {
        await recovery.getByRole('button', { name: '全部不继续' }).click()
        await expect(recovery).toBeHidden()
        await flush()
        await page.reload()
        await page.getByRole('treeitem', { name: /Title/ }).click()
        await expect(page.getByText('inspect the remote workspace', { exact: true }).first()).toBeVisible()
        await expect(recovery).toHaveCount(0)
        expect(calls).toHaveLength(1)
      } else {
        await recovery.getByRole('button', { name: /继续所选/ }).click()
        await expect(page.getByText('resumed on SSH', { exact: true }).first()).toBeVisible()
        // The resumed turn executes pwd and returns its result to the model without a second prompt.
        expect(calls).toHaveLength(3)
        expect(results.find(r => r.id === 'after')?.text).toContain('/srv/demo project')
      }
    } finally {
      server.close()
      await relay.close()
    }
  })

  test('SSH picks up the existing permission selector on every turn without a second prompt', async ({ page }) => {
    test.setTimeout(120_000)
    const server = await startMockRemoteHost()
    const relay = await startLoopbackWispServer()
    try {
      const cases = [
        ['工作区内修改', 'workspace-write'], ['仅可查看', 'read-only'], ['完全权限', 'danger-full-access'],
      ] as const
      const results = await mockModel(page, cases.flatMap(([, mode]) => [
        [{ type: 'tool_use', id: mode, name: 'bash', input: { command: 'echo alive; date' } }],
        [{ type: 'text', text: 'done ' + mode }],
      ]))
      await onboard(page, 'chat')
      await selectSshDemo(page, relay.url, server.info)
      for (const [label, mode] of cases) {
        if (mode !== 'workspace-write') await choosePermission(page, label)
        await send(page, 'check remote status ' + mode)
        await expect(page.getByText('done ' + mode, { exact: true }).first()).toBeVisible()
        expect(results.find(item => item.id === mode)?.text).toContain('alive\n' + mode)
      }
      // Workspace write has the longest label when the permission button expands.
      await choosePermission(page, '工作区内修改')
      const target = page.getByRole('button', { name: /SSH · .*demo project/ })
      const sendButton = page.getByRole('button', { name: '发送消息', exact: true })
      await expect(sendButton).toBeVisible()
      for (const width of [616, 390, 320]) {
        await page.setViewportSize({ width, height: 740 })
        await expect.poll(async () => {
          const [chip, send] = await Promise.all([target.boundingBox(), sendButton.boundingBox()])
          return Math.abs((chip!.y + chip!.height / 2) - (send!.y + send!.height / 2))
        }, { timeout: 5000 }).toBeLessThan(5)
      }
      await target.click()
      await expect(page.getByRole('dialog', { name: 'SSH 工作区' })).toContainText('/srv/demo project')
    } finally {
      server.close()
      await relay.close()
    }
  })

  test('SSH file policy confines the entire shell on Linux, including redirects and directory changes', async ({ page }) => {
    test.setTimeout(120_000)
    await onboard(page, 'chat')
    // Exercise the remote shell envelope with real bwrap. The SSH fixture never runs submitted scripts.
    const run = (command: string) => page.evaluate(command => (window as unknown as BrowserApiWindow)
      .__DSH_BROWSER__.vmExec('sh', ['-c', command], { cwd: '/workspaces/default' }), command)
    const write = "printf '%s' 'inside' > file.txt"
    const outside = 'cd .. && echo outside > outside.txt'
    const ok = await run(sshCommand(write, 'workspace-write'))
    expect(ok.exitCode, ok.stderr).toBe(0)
    expect((await run(sshCommand('cat file.txt', 'read-only'))).stdout).toBe('inside')
    expect((await run(sshCommand('echo changed > file.txt', 'read-only'))).exitCode).not.toBe(0)
    expect((await run(sshCommand(outside, 'workspace-write'))).exitCode).not.toBe(0)
    expect((await run(sshCommand('echo redirected > ../outside.txt', 'workspace-write'))).exitCode).not.toBe(0)
    expect((await run('ln -s .. parent')).exitCode).toBe(0)
    expect((await run(sshCommand('echo linked > parent/outside.txt', 'workspace-write'))).exitCode).not.toBe(0)
    const unavailable = await run('PATH=/missing\n' + sshCommand('echo changed > file.txt', 'workspace-write'))
    expect(unavailable.exitCode).toBe(126)
    expect(unavailable.stderr).toContain('requires bwrap')
    expect((await run('test ! -f ../outside.txt && cat file.txt')).stdout).toBe('inside')
    expect((await run(sshCommand(outside, 'danger-full-access'))).exitCode).toBe(0)
  })

  test('SSH uses the session permission preset and restores the pinned workspace without local Linux', async ({ page }) => {
    test.setTimeout(120_000)
    const server = await startMockRemoteHost()
    const other = await startMockRemoteHost()
    const relay = await startLoopbackWispServer()
    const nextRelay = await startLoopbackWispServer()
    const assets: string[] = []
    page.on('request', r => { if (/alpine-core|unkernel|tailscale-worker|easytier-worker/.test(r.url())) assets.push(r.url()) })
    try {
      const result = await mockModel(page, [
        [{ type: 'tool_use', id: 'ssh-1', name: 'bash', input: { command: 'ls -A' } }],
        [{ type: 'tool_use', id: 'ssh-2', name: 'write', input: { file_path: 'demo.txt', content: 'changed' } }],
        [{ type: 'tool_use', id: 'ssh-3', name: 'read', input: { file_path: 'demo.txt' } }],
        [{ type: 'tool_use', id: 'ssh-4', name: 'bash', input: { command: 'echo denied > ../outside.txt' } }],
        [{ type: 'text', text: 'remote finished' }],
      ])
      await onboard(page, 'chat')
      await page.evaluate(async second => {
        const api = (window as unknown as BrowserApiWindow).__DSH_BROWSER__
        await api.writeFile('/workspaces/default/demo.txt', new TextEncoder().encode('local'))
        await api.remoteHosts.save({ id: 'other', label: 'Other host', username: 'alice', host: '127.0.0.1',
          port: second.sshPort, hostKeyFingerprint: second.fingerprint, workingDirectory: '/srv/demo project', transport: 'auto', authMethod: 'password' })
        await api.remoteHosts.setSecret('other', { password: 'e2e-ssh-password' })
      }, other.info)
      await selectSshDemo(page, relay.url, server.info)
      const target = page.getByRole('button', { name: /SSH · .*demo project/ })
      await expect(page.getByRole('button', { name: /工作区内修改/ })).toBeVisible()
      await send(page, 'list the remote files')
      await page.getByText('remote finished').first().waitFor()
      expect(result[0]?.text).toContain('demo.txt')
      await expect(page.locator('[data-conversation-header-corner] button:visible').first()).toBeVisible()
      expect(result[2]?.text).toContain('changed')
      expect(result[3]?.error).toBe(true)
      expect(result[3]?.text).toContain('Read-only file system')
      await expect(page.getByRole('dialog', { name: '允许远程命令？' })).toHaveCount(0)
      expect(await readText(page, '/workspaces/default/demo.txt')).toBe('local')
      const otherFile = await page.evaluate(async () => {
        const ssh = (window as unknown as BrowserApiWindow).__DSH_BROWSER__.remoteHosts
        const path = await ssh.workspace('other', '/srv/demo project')
        return { path, ...await ssh.run(path, 'cat demo.txt') }
      })
      expect(otherFile.stdout).toBe('original\n')
      await openWorkspaceFiles(page)
      await expect(page.locator('[data-files-path][data-path-label]')).toHaveAttribute('title', '/srv/demo project')
      await page.locator('[data-files-path$="/src"]').click()
      await page.locator(`[data-files-path$="/src/a'b.txt"]`).click()
      await expect(page.locator('[data-textpreview-content]:visible')).toContainText('remote source')
      const previewPath = page.locator('[data-textpreview-path]:visible')
      await expect(previewPath).toHaveAttribute('title', "/srv/demo project/src/a'b.txt")
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { value: {
          writeText: async (value: string) => sessionStorage.setItem('copied', value),
        } })
      })
      await previewPath.click({ button: 'right' })
      await page.getByText('复制文件路径', { exact: true }).click()
      await expect.poll(() => page.evaluate(() => sessionStorage.getItem('copied'))).toBe("/srv/demo project/src/a'b.txt")
      await page.getByRole('tab', { name: '文件 关闭' }).click()
      await page.locator('[data-files-path$="/demo.txt"]').click()
      await expect(page.locator('[data-textpreview-content]:visible')).toContainText('changed')
      await target.click()
      const workspace = page.getByRole('dialog')
      await expect(workspace.getByRole('button', { name: '重新选择主机' })).toHaveCount(0)
      await workspace.getByRole('button', { name: 'Git Diff' }).click()
      await expect(page.getByRole('dialog')).toContainText('+changed')
      expect(await page.evaluate(() => performance.getEntriesByType('resource').some(e => e.name.includes('/xterm.')))).toBe(false)
      // Stop just the terminal worker after the PTY has started, without a remote exit message.
      await page.evaluate(() => {
        const Original = window.Worker
        window.Worker = class extends Original {
          constructor(url: string | URL, options?: WorkerOptions) {
            super(url, options)
            if (!options?.name?.startsWith('dsh-ssh-')) return
            window.Worker = Original
            window.addEventListener('test-ssh-crash', () => this.dispatchEvent(new ErrorEvent('error')), { once: true })
          }
        }
      })
      await page.getByRole('button', { name: 'SSH 终端' }).click()
      const screen = page.locator('.xterm-rows')
      await expect(screen).toContainText('PTY-ready')
      await page.getByRole('button', { name: '收起右侧边栏', exact: true }).click()
      await page.getByRole('button', { name: '打开右侧边栏', exact: true }).click()
      await expect(screen).toContainText('PTY-ready')
      // The terminal stays on the old socket, but another host must use the newly saved exit.
      const firstCount = relay.connections
      expect(firstCount).toBeGreaterThan(0)
      expect(nextRelay.connections).toBe(0)
      const afterSwitch = await page.evaluate(async ({ path, wispUrl }) => {
        const api = (window as unknown as BrowserApiWindow).__DSH_BROWSER__
        await api.setPreferences({ wispUrl })
        return await api.remoteHosts.run(path, 'cat demo.txt')
      }, { path: otherFile.path, wispUrl: nextRelay.url })
      expect(afterSwitch.stdout).toBe('original\n')
      expect(nextRelay.connections).toBeGreaterThan(0)
      expect(relay.connections).toBe(firstCount)
      await page.locator('.xterm-helper-textarea').focus()
      await page.keyboard.type('hello')
      await expect(screen).toContainText('hello')
      await page.evaluate(() => { window.dispatchEvent(new Event('test-ssh-crash')) })
      await expect(page.getByText(/SSH disconnected/).first()).toBeVisible()
      await page.reload()
      await expect(target).toBeVisible()
      const panel = page.locator('[data-session-panel-toggle]')
      if (await panel.getAttribute('aria-expanded') !== 'true') await panel.click()
      const environment = page.locator('[data-session-panel-section="environment"]')
      await expect(environment).toContainText('SSH Demo')
      await page.evaluate(async () => {
        const api = (window as unknown as { __DSH_BROWSER__: { remoteHosts: { delete(id: string): Promise<unknown> } } }).__DSH_BROWSER__
        await api.remoteHosts.delete('remote')
      })
      await expect(environment).toContainText('主机不可用')
      await expect(environment.getByRole('button', { name: '复制远程目录' })).toHaveCount(0)
      await panel.click()
      await target.click()
      await expect(workspace).toContainText('主机已删除或配置已更改')
      await expect(workspace.getByRole('button', { name: 'SSH 终端' })).toHaveCount(0)
      await expect(page.locator('[data-composer-input]')).not.toBeEditable()
      await page.keyboard.press('Escape')
      const open = page.getByRole('button', { name: '打开右侧边栏', exact: true })
      if (await open.isVisible()) await open.click()
      const guide = page.getByRole('button', { name: '新建终端 在会话工作区运行命令' })
      if (!(await guide.isVisible())) await page.getByRole('button', { name: '新标签页', exact: true }).click()
      await guide.click()
      await expect(page.getByRole('alert').filter({ hasText: 'SSH target changed' })).toBeVisible()
      expect(assets).toEqual([])
    } finally {
      other.close()
      server.close()
      await nextRelay.close()
      await relay.close()
    }
  })

  test('a new Standard session after Chat preserves its draft when switching to SSH and can cancel a running tool', async ({ page }) => {
    const server = await startMockRemoteHost()
    const relay = await startLoopbackWispServer()
    try {
      const tools: string[][] = []
      await mockModel(page, [
        [{ type: 'text', text: 'chat before SSH' }],
        [{ type: 'tool_use', name: 'bash', id: 'remote-wait', input: { command: 'wait-for-close' } }],
        [{ type: 'text', text: 'unexpected completion' }],
      ], tools)
      await onboard(page, 'chat')
      await send(page, 'initial chat')
      await expect(page.getByText('chat before SSH').first()).toBeVisible()
      expect(tools[0]).not.toContain('ssh_exec')
      expect(tools[0]).not.toContain('bash')
      await page.getByText('新会话', { exact: true }).first().click()
      await selectStandard(page)
      await page.locator('[data-composer-input]').fill('wait at the remote host')
      await page.evaluate(async ({ port, url }) => {
        const api = (window as unknown as BrowserApiWindow).__DSH_BROWSER__
        await api.setPreferences({ wispUrl: url })
        await api.remoteHosts.save({ id: 'new', label: 'New host', username: 'alice', host: '127.0.0.1',
          port, workingDirectory: '/srv/demo project', transport: 'auto', authMethod: 'password' })
        await api.remoteHosts.setSecret('new', { password: 'e2e-ssh-password' })
      }, { port: server.info.sshPort, url: relay.url })
      await page.getByRole('button', { name: '工作区主机 · 本地 VM' }).click()
      const picker = page.getByRole('dialog', { name: '选择文件夹' })
      await picker.getByLabel('选择主机').selectOption('new')
      const trust = page.locator('#dsh-remote-host-modal')
      await expect(trust).toContainText(server.info.fingerprint)
      await trust.getByRole('button', { name: /Trust and continue|信任并继续/ }).click({ timeout: 5000 })
      await expect(picker.getByText('src', { exact: true })).toBeVisible()
      await picker.getByRole('button', { name: '打开', exact: true }).click()
      await expect(page.getByRole('button', { name: '工作区主机 · New host' })).toBeVisible()
      await expect(page.locator('[data-composer-input]')).toContainText('wait at the remote host')
      expect(tools).toHaveLength(1)
      const workerReady = page.waitForEvent('worker', w => w.url().includes('remote-worker'))
      await page.locator('[data-composer-input]').press('Enter')
      const worker = await workerReady
      const disconnected = worker.waitForEvent('close', { timeout: 8000 })
      expect(tools[1]).not.toContain('ssh_exec')
      expect(tools[1]).toContain('bash')
      expect(tools[1]).toContain('read')
      await page.getByRole('button', { name: /停止|Stop/i }).first().click()
      await disconnected
      await expect(page.getByText('已停止').first()).toBeVisible()
      expect(tools).toHaveLength(2)
    } finally {
      server.close()
      await relay.close()
    }
  })

  test('wispAutoFallback', async ({ page }) => {
    interface WsClient {
      send(data: Buffer): void
      terminate(): void
      on(event: 'message', cb: (raw: Buffer) => void): void
    }
    interface WsServer {
      clients: Set<WsClient>
      address(): { port: number } | string | null
      once(event: 'listening', cb: () => void): void
      on(event: 'connection', cb: (ws: WsClient, req: { url?: string }) => void): void
      close(cb: () => void): void
    }
    // @ts-expect-error `ws` is a transitive dependency without bundled `.d.ts`
    const { WebSocketServer } = await import('ws') as { WebSocketServer: new (opts: { host: string; port: number }) => WsServer }
    let nativeFailedCount = 0
    const seenWispPaths: string[] = []
    const wispConnectTargets: string[] = []

    await page.route('http://*.nocors.example/**', async (route) => {
      nativeFailedCount += 1
      await route.abort('failed')
    })

    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>(resolve => wss.once('listening', () => resolve()))
    const wispPort = (wss.address() as { port: number }).port
    wss.on('connection', (ws, req) => {
      seenWispPaths.push(req.url ?? '')
      const wispFrame = (type: number, streamId: number, payload: Uint8Array): Buffer => {
        const out = Buffer.alloc(5 + payload.byteLength)
        out[0] = type
        out.writeUInt32LE(streamId, 1)
        out.set(payload, 5)
        return out
      }
      const credit = new Uint8Array(4)
      new DataView(credit.buffer).setUint32(0, 128, true)
      ws.send(wispFrame(0x03, 0, credit))

      const streams = new Map<number, { host: string; buf: string }>()
      ws.on('message', (raw: Buffer) => {
        const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
        if (bytes.byteLength < 5) return
        const type = bytes[0]!
        const streamId = bytes.readUInt32LE(1)
        const payload = bytes.subarray(5)
        if (type === 0x01) {
          const port = payload.readUInt16LE(1)
          const host = payload.subarray(3).toString('utf8')
          wispConnectTargets.push(`${host}:${String(port)}`)
          streams.set(streamId, { host, buf: '' })
          return
        }
        if (type === 0x02) {
          const st = streams.get(streamId)
          if (!st) return
          st.buf += payload.toString('utf8')
          if (!st.buf.includes('\r\n\r\n')) return
          const html = '<html><body><h1>No-CORS Guide Content</h1></body></html>'
          const httpResp = `HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: ${String(Buffer.byteLength(html))}\r\nConnection: close\r\n\r\n${html}`
          streams.delete(streamId)
          ws.send(wispFrame(0x02, streamId, Buffer.from(httpResp, 'utf8')))
          ws.send(wispFrame(0x04, streamId, new Uint8Array([0x02])))
        }
      })
    })

    const customWispBase = `ws://127.0.0.1:${String(wispPort)}/custom-wisp`
    try {
      const results = await mockModel(page, [
        [{ type: 'tool_use', id: 'wf-1', name: 'web_fetch', input: { url: 'http://docs.nocors.example/guide' } }],
        [{ type: 'text', text: 'Wisp read OK' }],
        [{ type: 'tool_use', id: 'wf-2', name: 'web_fetch', input: { url: 'http://docs.nocors.example/more' } }],
        [{ type: 'text', text: 'Wisp second read OK' }],
      ])
      await onboard(page, 'chat')
      await page.getByText('更多').last().click()
      await page.getByText('设置', { exact: true }).click()
      await page.getByRole('button', { name: '网络', exact: true }).click()

      // Configure a custom Wisp proxy URL in Settings → 网络 → 公网出口 (without trailing slash to verify normalization).
      const netRegion = page.getByRole('region', { name: '公网出口' })
      await netRegion.getByRole('tab', { name: '自定义' }).click()
      const wispInput = netRegion.getByRole('textbox', { name: 'Wisp 代理服务器' })
      await wispInput.waitFor()
      await wispInput.fill(customWispBase)
      await netRegion.getByRole('button', { name: '保存' }).click()
      await page.getByText('已保存 Wisp 代理地址').waitFor()
      const savedNet = JSON.parse((await readText(page, '/root/.dsh/dsh-browser.json')) ?? '{}') as { wispUrl?: string | null }
      expect(savedNet.wispUrl).toBe(`${customWispBase}/`)

      await page.reload()
      await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })
      await send(page, 'fetch guide over wisp')
      await page.getByText('Wisp read OK').first().waitFor({ timeout: 25_000 })

      expect(seenWispPaths).toContain('/custom-wisp/')
      expect(results[0]?.error).toBe(false)
      expect(wispConnectTargets).toContain('docs.nocors.example:80')
      const countAfterFirst = nativeFailedCount
      expect(countAfterFirst).toBeGreaterThanOrEqual(1)

      // Subsequent requests to cached `'wisp'` origins skip `nativeFetch` completely (`0` new failed native requests).
      const hits = wispConnectTargets.length
      await send(page, 'follow up turn')
      await page.getByText('Wisp second read OK').first().waitFor()
      expect(wispConnectTargets.length).toBeGreaterThan(hits)
      expect(nativeFailedCount).toBe(countAfterFirst)

      // Verify resetting custom Wisp proxy back to built-in default clears `wispUrl` in `/root/.dsh/dsh-browser.json`.
      await page.getByText('更多').last().click()
      await page.getByText('设置', { exact: true }).click()
      await page.getByRole('button', { name: '网络', exact: true }).click()
      await page.getByRole('region', { name: '公网出口' }).getByRole('tab', { name: '默认' }).click()
      await page.getByText('已恢复默认 Wisp 代理节点').waitFor()
      const resetNet = JSON.parse((await readText(page, '/root/.dsh/dsh-browser.json')) ?? '{}') as { wispUrl?: string | null }
      expect(resetNet.wispUrl).toBeNull()
    } finally {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    }
  })

  test('search', async ({ page }) => {
    const results = await mockModel(page, [[
      { type: 'tool_use', id: 'glob-all', name: 'glob', input: { pattern: '**/*.md' } },
      { type: 'tool_use', id: 'glob-dir', name: 'glob', input: { pattern: 'docs/*.md' } },
      { type: 'tool_use', id: 'grep', name: 'grep', input: { pattern: 'brow(ser)?', include: '**/*.md' } },
    ], [{ type: 'text', text: 'done' }]])
    await onboard(page)
    await page.evaluate(() => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.importFiles([
      { path: 'docs/a.md', bytes: new TextEncoder().encode('in a browser\n') },
      { path: '.git/HEAD', bytes: new TextEncoder().encode('ref: refs/heads/main\n') },
    ]))
    await send(page, 'search')
    await expect.poll(() => results.length).toBeGreaterThanOrEqual(3)
    expect(results[0]!.error).toBe(false)
    expect(results[0]!.text).toContain('README.md')
    expect(results[0]!.text).toContain('docs/a.md')
    expect(results[0]!.text).not.toContain('.git')
    expect(results[1]!.error).toBe(false)
    expect(results[1]!.text).toContain('docs/a.md')
    expect(results[1]!.text).not.toContain('README.md')
    expect(results[2]!.error).toBe(false)
    expect(results[2]!.text).toContain('Line 1')
  })

  test('deliverablesHostAndReadImage', async ({ page }) => {
    // 1x1 red PNG (68 bytes)
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const results = await mockModel(page, [[
      { type: 'tool_use', id: 'img', name: 'read_image', input: { file_path: 'pixel.png' } },
      { type: 'tool_use', id: 'pres', name: 'present', input: { files: [{ path: 'pixel.png' }] } },
    ], [{ type: 'text', text: 'done' }]])
    await onboard(page)
    await page.evaluate((b64) => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.importFiles([
      { path: 'pixel.png', bytes: Uint8Array.from(atob(b64), c => c.charCodeAt(0)) },
    ]), pngB64)
    // Verify `/api/present.host` routes through the Worker tunnel instead of 404ing on the static host.
    const hostInfo = await page.evaluate(async () => {
      const res = await fetch('api/present.host')
      return { ok: res.ok, status: res.status, body: await res.json() }
    })
    expect(hostInfo.ok).toBe(true)
    expect(hostInfo.body).toMatchObject({ name: expect.any(String), available: expect.any(Boolean) })
    await send(page, 'check image and present')
    await expect.poll(() => results.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(2)
    const imgResult = results.find(r => r.id === 'img')!
    expect(imgResult.error, imgResult.text).toBe(false)
    expect(imgResult.text).toContain('image/png image, 1x1 px')
    // Ensure the deliverables card renders without the host-error banner.
    await page.getByText('done').first().waitFor({ timeout: 15_000 })
    await expect(page.getByText('无法读取主机桌面信息')).toHaveCount(0)
    await expect(page.getByText('此主机没有可用的桌面', { exact: false })).toHaveCount(0)
  })

  test('officePreview', { tag: '@network' }, async ({ page }) => {
    test.setTimeout(120_000)
    const fixtures = await officeFixtures()
    const results = await mockModel(page, [[
      { type: 'tool_use', id: 'pres', name: 'present', input: { files: fixtures.map(f => ({ path: f.path })) } },
    ], [{ type: 'text', text: 'ready' }]])
    await onboard(page)
    await page.evaluate((items) => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.importFiles(
      items.map(i => ({ path: i.path, bytes: Uint8Array.from(atob(i.b64), c => c.charCodeAt(0)) })),
    ), fixtures)
    await send(page, 'show office files')
    await expect.poll(() => results.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(1)

    for (const name of ['demo.docx', 'deck.pptx']) {
      await page.getByRole('button', { name: new RegExp(name.replace('.', '\\.')) }).first().click()
      await expect(page.locator('[data-pdf-preview]:visible .textLayer').first()).toContainText(
        name === 'demo.docx' ? '这是一段中文正文' : '第一条要点', { timeout: 60_000 },
      )
      await expect(page.getByText('Office 预览不可用')).toHaveCount(0)
    }
  })

  test('permissions', async ({ page }) => {
    test.setTimeout(120_000)
    const cases: Array<[string, boolean, boolean]> = [['仅可查看', false, false], ['工作区内修改', true, false], ['完全权限', true, true]]
    for (const [idx, [mode, inside, outside]] of cases.entries()) {
      await page.unrouteAll()
      const tag = String(idx)
      const results = await mockModel(page, [[
        { type: 'tool_use', id: 'w-in', name: 'write', input: { file_path: `/workspaces/default/p${tag}.txt`, content: 'x\n' } },
        { type: 'tool_use', id: 'w-out', name: 'write', input: { file_path: `/workspaces/p${tag}.txt`, content: 'x\n' } },
        { type: 'tool_use', id: 'sh', name: 'bash', input: { description: 't', command: `touch /workspaces/default/b${tag}.txt; touch /workspaces/b${tag}.txt` } },
      ], [{ type: 'text', text: 'done' }]])
      if (idx === 0) await onboard(page)
      else {
        await page.getByText('新会话', { exact: true }).first().click()
        await selectStandard(page)
      }
      await choosePermission(page, mode)
      await send(page, `perm ${mode}`)
      await expect.poll(() => results.length).toBeGreaterThanOrEqual(3)
      expect((await readText(page, `/workspaces/default/p${tag}.txt`)) !== null).toBe(inside)
      expect((await readText(page, `/workspaces/default/b${tag}.txt`)) !== null).toBe(inside)
      expect((await readText(page, `/workspaces/p${tag}.txt`)) !== null).toBe(outside)
      expect((await readText(page, `/workspaces/b${tag}.txt`)) !== null).toBe(outside)
    }
  })

  test('agent edits harness configuration from the VM and Cordis reloads it live', async ({ page }) => {
    test.setTimeout(120_000)
    const configLine = 'maxEntries: 1'
    const path = '/root/.dsh/cordis.patch.yml'
    const results = await mockModel(page, [
      [{ type: 'tool_use', id: 'change-config', name: 'bash', input: {
        description: 'Limit workspace directory listing to one entry',
        command: `touch /workspaces/default/extra.txt && printf '%s\\n' '- id: workspace-files' '  config:' '    ${configLine}' > ${path}`,
      } }],
      [{ type: 'text', text: 'config-edit-complete' }],
    ])
    await onboard(page)
    await selectDefaultWorkspace(page)
    await choosePermission(page, '完全权限')
    await send(page, 'limit directory listings')
    await page.getByText('config-edit-complete').first().waitFor({ timeout: 60_000 })
    expect(results.find(result => result.id === 'change-config')).toMatchObject({ error: false })
    expect(await readText(page, path)).toContain(configLine)
    const truncated = page.getByText('条目太多，只显示了一部分。', { exact: true })
    await openWorkspaceFiles(page)
    await expect(async () => {
      await page.getByRole('button', { name: '重新读取', exact: true }).click()
      await expect(truncated).toBeVisible({ timeout: 2_000 })
    }).toPass({ timeout: 30_000 })
    await page.reload()
    await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })
    expect(await readText(page, path)).toContain(configLine)
    await openWorkspaceFiles(page)
    await expect(truncated).toBeVisible()
  })

  test('terminal', async ({ page }) => {
    await onboard(page)
    await page.getByRole('button', { name: /收起侧边栏|展开侧边栏|侧边栏/ }).last().click().catch(() => {})
    await page.getByRole('button', { name: '新建终端 在会话工作区运行命令' }).click()
    await page.locator('.xterm-rows').getByText(/[#$]/).first().waitFor({ timeout: 25_000 })
    await page.locator('.xterm-helper-textarea').first().focus()
    await page.keyboard.type('echo term-ok > term.txt && cat term.txt')
    await page.keyboard.press('Enter')
    await page.getByText(/^term-ok$/).first().waitFor({ timeout: 15_000 })
    expect(await readText(page, '/workspaces/default/term.txt')).toBe('term-ok\n')
  })

  test('stopCommand', async ({ page }) => {
    await mockModel(page, [[
      { type: 'tool_use', id: 'slow', name: 'bash', input: { description: 'slow', command: 'sleep 30' } },
    ], [{ type: 'text', text: 'done' }]])
    await onboard(page)
    await send(page, 'run slow command')
    const stop = page.getByRole('button', { name: /停止|Stop/i }).first()
    await stop.waitFor({ timeout: 15_000 })
    const t0 = Date.now()
    await stop.click()
    await page.getByText('已停止').first().waitFor({ timeout: 5_000 })
    expect(Date.now() - t0).toBeLessThan(5_000)
  })

  test('shellFeatures', async ({ page }) => {
    const cmd = "for i in 1 2 3; do echo $i; done | awk '{s+=$1} END {print s}' && echo x >/dev/null && cat /dev/null | wc -c && uname -a"
    const results = await mockModel(page, [[
      { type: 'tool_use', id: 'loop', name: 'bash', input: { description: 't', command: cmd } },
    ], [{ type: 'text', text: 'done' }]])
    await onboard(page)
    await send(page, 'loop')
    await expect.poll(() => results.length).toBeGreaterThanOrEqual(1)
    expect(results[0]!.error).toBe(false)
    expect(results[0]!.text).toContain('6\n0\n')
    expect(results[0]!.text).toMatch(/Linux unkernel .* aarch64 Linux/)
  })

  test('archive', async ({ page }) => {
    const cmd = 'echo hello > a.txt && zip -q out.zip a.txt && unzip -q -d out out.zip && cat out/a.txt && gzip -k a.txt && gunzip -c a.txt.gz'
    const results = await mockModel(page, [[
      { type: 'tool_use', id: 'arc', name: 'bash', input: { description: 't', command: cmd } },
    ], [{ type: 'text', text: 'done' }]])
    await onboard(page)
    await send(page, 'archive')
    await expect.poll(() => results.length).toBeGreaterThanOrEqual(1)
    expect(results[0]!.error).toBe(false)
    expect(results[0]!.text).toContain('hello\nhello\n')
  })

  test('curl', { tag: '@network' }, async ({ page }) => {
    const cmd = 'curl -fsS -o /tmp/example.html -w "%{http_code}\\n" https://example.com/ && grep -o "Example Domain" /tmp/example.html | head -n 1'
    const results = await mockModel(page, [[
      { type: 'tool_use', id: 'c', name: 'bash', input: { description: 't', command: cmd } },
    ], [{ type: 'text', text: 'done' }]])
    await onboard(page)
    await send(page, 'curl')
    await expect.poll(() => results.length).toBeGreaterThanOrEqual(1)
    expect(results[0]!.error).toBe(false)
    expect(results[0]!.text).toContain('200')
    expect(results[0]!.text).toContain('Example Domain')
  })

  test('python', { tag: '@network' }, async ({ page }) => {
    // Keep the cold install and network checks in the foreground until the test deadline.
    const timeoutMs = 240_000
    test.setTimeout(timeoutMs)
    const script = [
      'printf "import json, tempfile, numpy as np\\nopen(\'py.json\',\'w\').write(json.dumps({\'s\': int(np.arange(5).sum())}))\\nwith tempfile.NamedTemporaryFile(\'w\', delete=False) as f: f.write(\'tmp-ok\')\\nopen(\'/tmp/py_out.txt\',\'w\').write(open(\'/tmp/py_in.txt\').read())\\n" > /tmp/t.py',
      'printf "你好世界" > /tmp/py_in.txt',
      'python3 /tmp/t.py && cat py.json && cat /tmp/py_out.txt',
      'printf "管道中文" | python3 -c "import sys; print(sys.stdin.read())"',
      "python3 << 'EOF'\nprint('脚本中文')\nEOF",
      'echo \'{"b":1,"a":2}\' | python3 -m json.tool',
      'python3 -c "import sys; sys.stdin.close(); sys.stdout.close(); sys.stderr.close()"',
      'python3 -c "print(\'after-close-ok\')"',
      'python3 -c "import urllib.request; html = urllib.request.urlopen(\'https://example.com\').read().decode(); print(\'urllib-ok\' if \'Example Domain\' in html else \'urllib-fail\')"',
      'python3 -c "import requests; r = requests.get(\'https://example.com\'); print(\'requests-ok\' if r.status_code == 200 and \'Example Domain\' in r.text else f\'requests-fail:{r.status_code}\')"',
      'python3 -c "import openpyxl, docx, pptx, pypdf; wb = openpyxl.Workbook(); wb.active[\'A1\'] = \'xlsx-ok\'; wb.save(\'/tmp/t.xlsx\'); d = docx.Document(); d.add_paragraph(\'docx-ok\'); d.save(\'/tmp/t.docx\'); p = pptx.Presentation(); p.slides.add_slide(p.slide_layouts[0]); p.save(\'/tmp/t.pptx\'); print(openpyxl.load_workbook(\'/tmp/t.xlsx\').active[\'A1\'].value, docx.Document(\'/tmp/t.docx\').paragraphs[0].text, len(pptx.Presentation(\'/tmp/t.pptx\').slides), hasattr(pypdf, \'PdfReader\'))"',
      // CacheControl maps a file opened for writing, even for a read-only view.
      `python3 - <<'PY'
import mmap, os, tempfile
for directory in [None, os.environ["XDG_CACHE_HOME"]]:
    with tempfile.NamedTemporaryFile(dir=directory) as f:
        f.write(b"download")
        f.flush()
        with mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as data:
            assert data[:] == b"download"
print("mmap-ok")
PY`,
      'test "$XDG_CACHE_HOME" = "$TMPDIR/cache" && ! pip cache dir >/dev/null 2>&1 && echo cache-disabled',
      '(unset PIP_NO_CACHE_DIR; test "$(pip cache dir)" = "$XDG_CACHE_HOME/pip") && echo cache-opt-in',
      // tabulate ships with the Python image. Force a real HTTP download through pip's default configuration.
      'pip install --ignore-installed --no-deps --target /tmp/pip-check tabulate && (cd /tmp/pip-check && python3 -c "import tabulate; assert tabulate.__file__.startswith(\'/tmp/pip-check/\'); print(\'tab-ok\')")',
      'test ! -e "$XDG_CACHE_HOME/pip" && echo no-pip-cache',
    ].join('\n')
    const results = await mockModel(page, [
      [{ type: 'tool_use', id: 'py', name: 'bash', input: { description: 't', command: script, timeoutMs } }],
      [
        { type: 'tool_use', id: 'par-1', name: 'bash', input: { description: 'p1', command: 'echo \'{"k":"v1"}\' | python3 -m json.tool && python3 -c "import sys; sys.stdout.close()"' } },
        { type: 'tool_use', id: 'par-2', name: 'bash', input: { description: 'p2', command: 'python3 -c "import sys; sys.path.insert(0, \'/nonexistent\'); print(\'par2-ok\')"' } },
        { type: 'tool_use', id: 'par-3', name: 'bash', input: { description: 'p3', command: 'python3 -c "import sys; print(\'par3-ok\', \'/nonexistent\' not in sys.path)"' } },
      ],
      [{ type: 'text', text: 'done' }],
    ])
    await onboard(page)
    await send(page, 'python')
    await expect.poll(() => results.length, { timeout: timeoutMs }).toBeGreaterThanOrEqual(4)
    expect(results[0]!.error).toBe(false)
    expect(results[0]!.text).toContain('{"s": 10}')
    expect(results[0]!.text).toContain('你好世界')
    expect(results[0]!.text).toContain('管道中文')
    expect(results[0]!.text).toContain('脚本中文')
    expect(results[0]!.text).toContain('"a": 2')
    expect(results[0]!.text).toContain('after-close-ok')
    expect(results[0]!.text).toContain('urllib-ok')
    expect(results[0]!.text).toContain('requests-ok')
    expect(results[0]!.text).toContain('xlsx-ok docx-ok 1 True')
    expect(results[0]!.text).toContain('mmap-ok')
    expect(results[0]!.text).toContain('cache-disabled')
    expect(results[0]!.text).toContain('cache-opt-in')
    expect(results[0]!.text).toContain('tab-ok')
    expect(results[0]!.text).toContain('no-pip-cache')
    const byId = new Map(results.map(r => [r.id, r]))
    expect(byId.get('par-1')!.error).toBe(false)
    expect(byId.get('par-1')!.text).toContain('"k": "v1"')
    expect(byId.get('par-2')!.error).toBe(false)
    expect(byId.get('par-2')!.text).toContain('par2-ok')
    expect(byId.get('par-3')!.error).toBe(false)
    expect(byId.get('par-3')!.text).toContain('par3-ok True')
  })

  test('pdftotext', async ({ page }) => {
    test.setTimeout(90_000)
    const pdf = readFileSync(join(ROOT, 'fixtures-sample-pdf.b64'), 'utf8')
    const results = await mockModel(page, [[{ type: 'tool_use', id: 'pdf', name: 'bash', input: { description: 't', command: 'pdftotext -f 2 sample.pdf - && pdftotext sample.pdf && grep -c page sample.txt' } }], [{ type: 'text', text: 'done' }]])
    await onboard(page)
    await page.evaluate((b64) => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.importFiles([
      { path: 'sample.pdf', bytes: Uint8Array.from(atob(b64), c => c.charCodeAt(0)) },
    ]), pdf)
    await send(page, 'pdf')
    await expect.poll(() => results.length, { timeout: 60_000 }).toBeGreaterThanOrEqual(1)
    const result = results[0]!
    expect(result.error, result.text).toBe(false)
    // The bash tool appends first-use package download progress in a stderr section.
    const [stdout] = result.text.split('[stderr]\n', 1)
    expect(stdout.trim()).toMatch(/^Second page text\s+2$/)
  })

  test('kwbox enforces the bash tool policy even when a script changes its environment', async ({ page }) => {
    test.setTimeout(100_000)
    const command = `for dir in "$TMPDIR" "$XDG_CACHE_HOME"; do
        if touch "$dir/check-write" 2>/dev/null; then echo wrote "$dir"; else echo denied "$dir"; fi
      done
      unset DSH_SANDBOX_MODE; export DSH_SANDBOX_ROOTS=/workspaces:/root
      node -e 'const fs = require("fs"); for (const path of ["kw-in", "/workspaces/kw-out", "/root/.dsh/kw-out"]) {
        try { fs.writeFileSync(path, "ok"); console.log("wrote", path) } catch { console.log("denied", path) }
      }'`
    const results = await mockModel(page, ['ro', 'rw'].flatMap(id => [
      [{ type: 'tool_use' as const, id, name: 'bash', input: {
        description: 'check writes', command: id === 'rw' ? command + '\nnpm config get cache' : command,
      } }],
      [{ type: 'text' as const, text: 'done ' + id }],
    ]))
    await onboard(page)
    await choosePermission(page, '仅可查看')
    await send(page, 'check read only')
    await page.getByText('done ro', { exact: true }).first().waitFor()
    expect(results[0]!.text).toContain('denied kw-in')
    expect(results[0]!.text).toContain('denied /data/dsh-tmp\n')
    expect(results[0]!.text).toContain('denied /data/dsh-tmp/cache')
    expect(await readText(page, '/workspaces/default/kw-in')).toBeNull()
    await choosePermission(page, '工作区内修改')
    await send(page, 'check workspace')
    await expect.poll(() => results.length).toBe(2)
    expect(results[1]!.text).toContain('wrote kw-in')
    expect(results[1]!.text).toContain('wrote /data/dsh-tmp\n')
    expect(results[1]!.text).toContain('wrote /data/dsh-tmp/cache')
    expect(results[1]!.text).toContain('/tmp/.npm')
    expect(await readText(page, '/workspaces/default/kw-in')).toBe('ok')
    expect(await readText(page, '/workspaces/kw-out')).toBeNull()
    expect(await readText(page, '/root/.dsh/kw-out')).toBeNull()
  })

  test('gitPermissions', async ({ page }) => {
    const commit = 'git init -q .; git add -A && git -c user.name=t -c user.email=t@t commit -q -m c && git log --oneline | wc -l'
    const results = await mockModel(page, [[{ type: 'tool_use', id: 'g', name: 'bash', input: { description: 't', command: commit } }], [{ type: 'text', text: 'done' }]])
    await onboard(page)
    await choosePermission(page, '仅可查看')
    await selectDefaultWorkspace(page)
    await expect(page.getByRole('button', { name: '标准模式' }).first()).toBeVisible()
    await expect(page.getByRole('button', { name: /仅可查看/ }).first()).toBeVisible()
    await send(page, 'commit read-only')
    await expect.poll(() => results.length).toBeGreaterThanOrEqual(1)
    expect(results[0]!.text).toMatch(/EACCES|denied|Read-only file system/i)
    expect(await readText(page, '/workspaces/default/.git/HEAD')).toBeNull()
  })

  test('kwbox returns control to the interactive terminal with stdin still open', async ({ page }) => {
    await onboard(page)
    await page.getByRole('button', { name: /收起侧边栏|展开侧边栏|侧边栏/ }).last().click().catch(() => {})
    await page.getByRole('button', { name: '新建终端 在会话工作区运行命令' }).click()
    const rows = page.locator('.xterm-rows')
    await rows.getByText(/[#$]/).first().waitFor({ timeout: 25_000 })
    await page.locator('.xterm-helper-textarea').first().focus()
    await page.keyboard.type(`node -e 'require("fs").writeFileSync("kw-terminal","hello");console.log(600*7)'`)
    await page.keyboard.press('Enter')
    await rows.getByText('4200', { exact: true }).first().waitFor({ timeout: 25_000 })
    await page.keyboard.type('echo "linux-$(cat kw-terminal)"')
    await page.keyboard.press('Enter')
    await expect(rows).toContainText('linux-hello')
  })

  test('gitTerminal', async ({ page }) => {
    await onboard(page)
    await page.getByRole('button', { name: /收起侧边栏|展开侧边栏|侧边栏/ }).last().click().catch(() => {})
    await page.getByRole('button', { name: '新建终端 在会话工作区运行命令' }).click()
    await page.locator('.xterm-rows').getByText(/[#$]/).first().waitFor({ timeout: 25_000 })
    await page.locator('.xterm-helper-textarea').first().focus()
    await page.keyboard.type('git init -q && git config user.name T && git config user.email t@t && git add -A && git commit -q -m first && git --no-pager log --oneline')
    await page.keyboard.press('Enter')
    await page.getByText(/[0-9a-f]{7} .*first/).waitFor({ timeout: 15_000 })
  })

  test('Edge.js PTC retains TypeScript state, writes to the workspace and respects a read-only session', { tag: '@sandbox' }, async ({ page }) => {
    test.setTimeout(100_000)
    const archive = Promise.withResolvers<void>()
    await page.context().route(/\/edge\.[a-f0-9]+\.webc\.gz/, async route => {
      await archive.promise
      await route.continue()
    })
    const results = await mockModel(page, [
      [{ type: 'tool_use', id: 'first', name: 'run_code', input: {
        description: 'Start a counter', code: 'const n: number = 41; inspect(n)',
      } }],
      [{ type: 'tool_use', id: 'second', name: 'run_code', input: {
        description: 'Save counter',
        code: 'const fs = await import("node:fs/promises"); await fs.writeFile("ptc-result.txt", String(n+1)); inspect(await fs.readFile("ptc-result.txt", "utf8"))',
      } }],
      [{ type: 'text', text: 'Saved counter' }],
      [{ type: 'tool_use', id: 'readonly', name: 'run_code', input: {
        description: 'Attempt a write', code: 'await (await import("node:fs/promises")).writeFile("ptc-result.txt", "oops")',
      } }],
      [{ type: 'text', text: 'Checked permissions' }],
    ])
    await onboard(page, 'chat')
    await page.getByRole('button', { name: '聊天模式' }).first().click()
    await page.getByRole('menuitem', { name: /PTC 模式/ }).click()
    await selectDefaultWorkspace(page)
    await send(page, 'Run a program')
    const progress = page.getByRole('progressbar', { name: /edge/i })
    try {
      await expect(progress).toBeVisible({ timeout: 10_000 })
      await expect(progress).toHaveAttribute('aria-valuetext', /^[1-9]\d?%, .* \/ [\d.]+ MB/)
    } finally { archive.resolve() }
    await expect(page.getByText('Saved counter', { exact: true }).first()).toBeVisible({ timeout: 30_000 })
    await expect(progress).toHaveCount(0)
    expect(results).toEqual([
      { id: 'first', error: false, text: '41\n' },
      { id: 'second', error: false, text: '42\n' },
    ])
    expect(await readText(page, '/workspaces/default/ptc-result.txt')).toBe('42')
    await choosePermission(page, '仅可查看')
    await send(page, 'Try to overwrite the file')
    await expect.poll(() => results.length, { timeout: 30_000 }).toBe(3)
    expect(results[2]!.text).toMatch(/EPERM|EACCES|permission denied|read-only file system/i)
    expect(await readText(page, '/workspaces/default/ptc-result.txt')).toBe('42')
  })

  test('Edge.js creation mode installs a local decoration and reloads edits in the composer', async ({ page }) => {
    test.setTimeout(100_000)
    const results = await mockModel(page, [
      [{ type: 'tool_use', id: 'install', name: 'plugin_manager', input: {
        action: 'install_bundle', target: '/workspaces/default/my-plugin',
      } }],
      [{ type: 'text', text: 'Installed decoration' }],
    ])
    await onboard(page, 'chat')
    await page.getByRole('button', { name: '聊天模式' }).first().click()
    await page.getByText('创造模式', { exact: true }).last().click()
    const folder = join(ROOT, '../vendor/deepseek-harness/packages/preset/agent-preset/skills/dsh-doc/templates/decoration')
    const files = ['package.json', 'index.js', 'client.js', 'cordis.patch.yml'].map(file => ({
      path: 'my-plugin/' + file,
      data: readFileSync(join(folder, file), 'utf8').replace('viewBox:', "'data-local-test': 'original', viewBox:"),
    }))
    await page.evaluate(items => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.importFiles(
      items.map(item => ({ path: item.path, bytes: new TextEncoder().encode(item.data) })),
    ), files)
    await selectDefaultWorkspace(page)
    await choosePermission(page, '完全权限')
    await send(page, 'Install the local plugin')
    await expect.poll(() => results.length, { timeout: 30_000 }).toBe(1)
    expect(results[0]!.error, results[0]!.text).toBe(false)
    await expect(page.locator('[data-local-test="original"]')).toBeVisible()
    const client = files.find(file => file.path.endsWith('/client.js'))!
    await page.evaluate(({ path, data }) => (globalThis as unknown as BrowserApiWindow).__DSH_BROWSER__.writeFile(
      '/workspaces/default/' + path, new TextEncoder().encode(data.replace("'original'", "'updated'")),
    ), client)
    await expect(page.locator('[data-local-test="updated"]')).toBeVisible()
    await expect(page.locator('[data-local-test="original"]')).toHaveCount(0)
  })

  test('signIn', { tag: '@network' }, async ({ page, context }) => {
    await page.goto('/')
    await page.getByRole('button', { name: '继续' }).click({ timeout: 20_000 }).catch(() => {})
    const popup = context.waitForEvent('page', { timeout: 20_000 })
    await page.getByRole('button', { name: '登录', exact: true }).click()
    const authorize = await popup
    await authorize.waitForURL(/^https:\/\/platform\.deepseek\.com\//, { timeout: 20_000 }).catch(() => {})
    expect(authorize.url().startsWith('https://platform.deepseek.com/')).toBe(true)
    await authorize.close()
    const callback = await context.newPage()
    await callback.goto(`http://127.0.0.1:${String(PORT)}/oauth/callback?code=fake&state=forged`)
    await callback.getByText(/state mismatch/).waitFor({ timeout: 10_000 })
  })

  test('signInPaste', { tag: '@network' }, async ({ page, context }) => {
    test.skip(LAN_BASE === undefined, 'no LAN IPv4 address')
    await page.goto(LAN_BASE!)
    await page.getByRole('button', { name: '继续' }).click({ timeout: 20_000 }).catch(() => {})
    const popup = context.waitForEvent('page', { timeout: 20_000 })
    await page.getByRole('button', { name: '登录', exact: true }).click({ timeout: 20_000 })
    const authorize = await popup
    await authorize.waitForURL(/^https:\/\/platform\.deepseek\.com\//, { timeout: 20_000 })
    await authorize.close()
    const modal = page.getByRole('dialog', { name: '完成 DeepSeek 登录' })
    await modal.waitFor({ timeout: 10_000 })
    const link = modal.getByRole('link', { name: /打开 DeepSeek 登录页/ })
    await link.waitFor({ timeout: 10_000 })
    expect(await link.getAttribute('href')).toMatch(/^https:\/\/platform\.deepseek\.com\//)
    await modal.getByRole('textbox').fill('127.0.0.1:41917/oauth/callback?code=fake&state=forged')
    await modal.getByRole('button', { name: '完成登录' }).click()
    await modal.getByText(/state mismatch/).waitFor({ timeout: 10_000 })
  })
})

async function openLocalMounts(page: Page) {
  await onboard(page)
  await send(page, 'Start a session')
  await expect(page.getByText('Mount test ready', { exact: true }).first()).toBeVisible()
  await page.getByRole('navigation', { name: '全局面板' }).getByRole('button', { name: '插件', exact: true }).click()
  await setExperimentalPlugin(page, '本地文件夹', true)
  await page.getByRole('treeitem', { name: /^Title/ }).first().click()
  const show = page.locator('[data-session-panel-toggle]')
  await expect(show).toBeVisible({ timeout: 5000 })
  if (await show.getAttribute('aria-expanded') !== 'true') await show.click()
}

test('chrome-only: manage shared local folders in the session panel and remount after restart', async ({ page }) => {
  test.setTimeout(120_000)
  await mockModel(page, [[{ type: 'text', text: 'Mount test ready' }]])
  await openLocalMounts(page)
  await page.evaluate(() => {
    let index = 0
    Object.assign(window, { showDirectoryPicker: async ({ mode }: { mode: string }) => {
      const root = await navigator.storage.getDirectory()
      if (mode !== 'readwrite') throw Error('unexpected picker mode')
      const folder = await root.getDirectoryHandle(index++ ? '报告 (2026)' : '报告 2026', { create: true })
      const file = await folder.getFileHandle('input.txt', { create: true })
      const writable = await file.createWritable()
      await writable.write('abc')
      await writable.close()
      return folder
    } })
  })
  const section = page.locator('[data-session-panel-section="local-folders"]')
  const add = section.getByRole('button', { name: '添加本地文件夹' })
  await expect(add).toHaveText('')
  await expect(add.locator('svg')).toBeVisible()
  await expect(section).not.toContainText('所有本地工作区共享')
  await add.click({ timeout: 6000 })
  await expect(section.getByText('报告 2026', { exact: true })).toBeVisible()
  await expect(section.getByRole('checkbox')).toHaveCount(0)
  await add.click({ timeout: 6000 })
  await expect(section.getByText('报告 (2026)', { exact: true })).toBeVisible()
  await expect(section).not.toContainText('/mnt/')
  await add.click() // Selecting the second folder again must not duplicate it.
  await expect(add).toBeEnabled()
  await expect(section.getByRole('alert')).toHaveCount(0)
  expect(await defaultWorkspaceFolders(page)).toEqual([
    { kind: 'dir', path: '/workspaces/default' },
    { kind: 'dir', path: '/mnt/报告-2026' },
    { kind: 'dir', path: '/mnt/报告-2026-2' },
  ])
  await expect(page.locator('[data-session-panel-project] [data-folder-badge="count"]')).toHaveText('+2')
  const remove = section.getByRole('button', { name: '卸载 报告 2026', exact: true })
  await expect(remove).toHaveText('')
  await expect(remove.locator('svg')).toBeVisible()
  const header = await section.getByRole('heading', { name: '本地文件夹' }).boundingBox()
  const plus = await add.boundingBox()
  expect(Math.abs(plus!.y + plus!.height / 2 - header!.y - header!.height / 2)).toBeLessThan(4)
  expect(plus!.x).toBeGreaterThan(header!.x + header!.width)
  const run = (command: string) => page.evaluate(async command =>
    (window as unknown as BrowserApiWindow).__DSH_BROWSER__.vmExec('bash', ['-ec', command]), command)
  expect(await run('echo xyz >> /mnt/报告-2026/input.txt; cat /mnt/报告-2026/input.txt')).toMatchObject({ exitCode: 0, stdout: 'abcxyz\n' })
  expect((await run('echo second > /mnt/报告-2026-2/input.txt')).exitCode).toBe(0)
  await page.evaluate(() => (window as unknown as BrowserApiWindow).__DSH_BROWSER__.vmStop())
  expect((await run('cat /mnt/报告-2026/input.txt')).stdout).toBe('abcxyz\n')
  await remove.click()
  await expect(section.getByText('报告 2026', { exact: true })).toHaveCount(0)
  expect((await run('ls /mnt')).stdout.trim()).toBe('报告-2026-2')
  await page.evaluate(() => (window as unknown as BrowserApiWindow).__DSH_BROWSER__.flush())
  // Simulate the browser returning to prompt on reload without opening an OS dialog.
  await page.addInitScript(() => {
    const proto = FileSystemHandle.prototype as any
    const query = proto.queryPermission
    const request = proto.requestPermission
    proto.queryPermission = function (options: { mode: string }) {
      if (this.name !== '报告 (2026)') return query.call(this, options)
      sessionStorage.setItem('queried', options.mode)
      return Promise.resolve('prompt')
    }
    proto.requestPermission = function (options: { mode: string }) {
      if (this.name !== '报告 (2026)') return request.call(this, options)
      sessionStorage.setItem('requested', options.mode)
      return Promise.resolve('granted')
    }
  })
  await page.reload()
  await page.locator('[data-composer-input]').waitFor()
  await expect.poll(async () => (await run('ls /mnt')).stdout.trim()).toBe('报告-2026-2')
  expect(await defaultWorkspaceFolders(page)).toEqual([
    { kind: 'dir', path: '/workspaces/default' },
    { kind: 'dir', path: '/mnt/报告-2026-2' },
  ])
  expect(await page.evaluate(() => sessionStorage.getItem('queried'))).toBe('readwrite')
  expect(await page.evaluate(() => sessionStorage.getItem('requested'))).toBeNull()
  const show = page.locator('[data-session-panel-toggle]')
  if (await show.getAttribute('aria-expanded') !== 'true') await show.click()
  const restore = page.getByRole('button', { name: '恢复访问', exact: true })
  await restore.click({ timeout: 5000 })
  await expect(restore).toHaveCount(0)
  expect(await page.evaluate(() => sessionStorage.getItem('requested'))).toBe('readwrite')
  expect((await run('cat /mnt/报告-2026-2/input.txt')).stdout).toBe('second\n')
  await page.getByRole('navigation', { name: '全局面板' }).getByRole('button', { name: '插件', exact: true }).click()
  await setExperimentalPlugin(page, '本地文件夹', false)
  await expect.poll(async () => (await run('ls /mnt')).stdout.trim()).toBe('')
  await setExperimentalPlugin(page, '本地文件夹', true)
  await expect.poll(async () => (await run('ls /mnt')).stdout.trim()).toBe('报告-2026-2')
  await page.getByRole('treeitem', { name: /^Title/ }).first().click()
  await openDataSettings(page)
  expect(Object.keys(unzipSync(await downloadWorkspace(page, '默认')))).toEqual(['README.md'])
  await page.evaluate(() => {
    Object.assign(window, { showDirectoryPicker: async () => (await navigator.storage.getDirectory()).getDirectoryHandle('shared', { create: true }) })
  })
  await page.getByRole('button', { name: '添加本地文件夹' }).click()
  await expect(page.getByRole('button', { name: '卸载 shared' })).toBeEnabled()
  expect(await defaultWorkspaceFolders(page)).toEqual([
    { kind: 'dir', path: '/workspaces/default' },
    { kind: 'dir', path: '/mnt/报告-2026-2' },
  ])
})

test('chrome-only: local mount tools share writes with sandboxed Bash and respect read-only sessions', async ({ page }) => {
  test.setTimeout(120_000)
  const file_path = '/mnt/tools/nested/result.txt'
  const results = await mockModel(page, [
    [{ type: 'text', text: 'Mount test ready' }],
    [{ type: 'tool_use', id: 'new', name: 'write', input: { file_path, content: 'from Host\n' } }],
    [{ type: 'tool_use', id: 'read', name: 'read', input: { file_path } }],
    [{ type: 'tool_use', id: 'edit', name: 'edit', input: { file_path, old_string: 'Host', new_string: 'edit' } }],
    [{ type: 'tool_use', id: 'bash', name: 'bash', input: { description: 'append', command: 'cat ' + file_path + '; echo guest >> ' + file_path } }],
    [{ type: 'tool_use', id: 'again', name: 'read', input: { file_path } }],
    [{ type: 'text', text: 'Mount tools done' }],
    [{ type: 'tool_use', id: 'readonly-read', name: 'read', input: { file_path } }],
    [{ type: 'tool_use', id: 'deny-file', name: 'write', input: { file_path: '/mnt/tools/no.txt', content: 'no' } }],
    [{ type: 'tool_use', id: 'deny-shell', name: 'bash', input: { description: 'check', command: 'echo no > /mnt/tools/no.txt' } }],
    [{ type: 'text', text: 'Readonly done' }],
    [{ type: 'tool_use', id: 'other', name: 'bash', input: { description: 'shared', command: 'pwd; echo shared >> ' + file_path + '; cat ' + file_path } }],
    [{ type: 'text', text: 'Other workspace done' }],
    [{ type: 'tool_use', id: 'full', name: 'bash', input: { description: 'full', command: 'echo full >> ' + file_path + '; tail -2 ' + file_path } }],
    [{ type: 'text', text: 'Full access done' }],
  ])
  await openLocalMounts(page)
  await page.evaluate(() => {
    Object.assign(window, { showDirectoryPicker: async () => (await navigator.storage.getDirectory()).getDirectoryHandle('tools', { create: true }) })
  })
  await page.getByRole('button', { name: '添加本地文件夹' }).click()
  await expect(page.getByRole('button', { name: '卸载 tools', exact: true })).toBeVisible()
  await choosePermission(page, '工作区内修改')
  const request = page.waitForRequest(r => r.url().includes('/messages') && !!r.postData()?.includes('Use the local folder'))
  await send(page, 'Use the local folder')
  expect((await request).postData()).toContain('/mnt/tools')
  expect(await defaultWorkspaceFolders(page)).toEqual([
    { kind: 'dir', path: '/workspaces/default' },
    { kind: 'dir', path: '/mnt/tools' },
  ])
  await expect.poll(() => results.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(5)
  expect(results.filter(r => r.error)).toEqual([])
  expect(results.find(r => r.id === 'read')?.text).toContain('from Host')
  expect(results.find(r => r.id === 'bash')?.text).toContain('from edit')
  expect(results.find(r => r.id === 'again')?.text).toContain('guest')
  await expect(page.getByText('Mount tools done', { exact: true }).first()).toBeVisible()
  await choosePermission(page, '仅可查看')
  await send(page, 'Check permissions')
  await expect.poll(() => results.some(r => r.id === 'deny-shell')).toBe(true)
  expect(results.find(r => r.id === 'readonly-read')?.text).toContain('guest')
  expect(results.find(r => r.id === 'deny-file')?.error).toBe(true)
  const files = await page.evaluate(async () => {
    const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('tools')
    const nested = await folder.getDirectoryHandle('nested')
    return {
      denied: await folder.getFileHandle('no.txt').then(() => false, () => true),
      content: await (await (await nested.getFileHandle('result.txt')).getFile()).text(),
    }
  })
  expect(files).toEqual({ denied: true, content: 'from edit\nguest\n' })
  await expect(page.getByText('Readonly done', { exact: true }).first()).toBeVisible()
  await page.evaluate(() => (window as unknown as BrowserApiWindow).__DSH_BROWSER__.vmExec('mkdir', ['-p', '/workspaces/second']))
  await page.getByText('新会话', { exact: true }).first().click()
  await selectStandard(page)
  await page.getByRole('button', { name: '工作区主机 · 本地 VM' }).click({ timeout: 5000 })
  const picker = page.getByRole('dialog', { name: '选择文件夹' })
  await picker.getByRole('button', { name: 'second', exact: true }).click({ timeout: 5000 })
  await picker.getByRole('button', { name: '打开', exact: true }).click()
  await choosePermission(page, '工作区内修改')
  await send(page, 'Update the shared folder')
  await expect(page.getByText('Other workspace done', { exact: true }).first()).toBeVisible()
  expect(results.find(r => r.id === 'other')?.text).toContain('/workspaces/second\nfrom edit\nguest\nshared')
  await choosePermission(page, '完全权限')
  await send(page, 'Check full access')
  await expect(page.getByText('Full access done', { exact: true }).first()).toBeVisible()
  expect(results.find(r => r.id === 'full')?.text).toContain('shared\nfull')
  const show = page.locator('[data-session-panel-toggle]')
  if (await show.getAttribute('aria-expanded') !== 'true') await show.click()
  const project = page.locator('[data-session-panel-project]')
  await expect(project).toContainText('second')
  await expect(project.locator('[data-folder-badge]')).toHaveCount(0)
  await page.evaluate(() => {
    Object.assign(window, { showDirectoryPicker: async () => (await navigator.storage.getDirectory()).getDirectoryHandle('extra', { create: true }) })
  })
  await page.getByRole('button', { name: '添加本地文件夹' }).click()
  await expect(project.locator('[data-folder-badge="count"]')).toHaveText('+1')
  expect(await defaultWorkspaceFolders(page)).toEqual([
    { kind: 'dir', path: '/workspaces/default' },
    { kind: 'dir', path: '/mnt/tools' },
  ])
  await page.evaluate(() => (window as unknown as BrowserApiWindow).__DSH_BROWSER__.writeFile(
    '/workspaces/second/own.txt', new TextEncoder().encode('second'),
  ))
  await openDataSettings(page)
  const entries = unzipSync(await downloadWorkspace(page, 'second'))
  expect(Object.keys(entries)).toEqual(['own.txt'])
})

test('chrome-only: local mount conversions use Host grants for Office, FFmpeg and ONNX', { tag: '@sandbox' }, async ({ page }) => {
  test.setTimeout(180_000)
  const command = [
    'set -e',
    'cd /mnt/media',
    'soffice --headless --convert-to pdf --outdir out demo.docx',
    'head -c 4 out/demo.pdf',
    'ffmpeg -loglevel error -y -f lavfi -i sine=frequency=440:duration=0.1 out/tone.wav',
    'ffprobe -v error -show_entries stream=codec_name out/tone.wav',
    'onnx-run run add.onnx --in input.json --out out/result.json',
  ].join('\n')
  const forged = 'DSH_SANDBOX_MODE=workspace-write DSH_SANDBOX_ROOTS=/mnt soffice --convert-to pdf --outdir /mnt/media/denied /mnt/media/demo.docx'
  const results = await mockModel(page, [
    [{ type: 'text', text: 'Mount test ready' }],
    [{ type: 'tool_use', id: 'convert', name: 'bash', input: { description: 'convert', command, timeoutMs: 120_000 } }],
    [{ type: 'text', text: 'Conversions done' }],
    [{ type: 'tool_use', id: 'denied', name: 'bash', input: { description: 'check', command: forged } }],
    [{ type: 'text', text: 'Permission check done' }],
  ])
  await openLocalMounts(page)
  const tensor = { type: 'float32', dims: [1, 3], data: [1, 2, 3] }
  await page.evaluate(items => {
    Object.assign(window, { showDirectoryPicker: async () => {
      const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('media', { create: true })
      for (const item of items) {
        const stream = await (await folder.getFileHandle(item.path, { create: true })).createWritable()
        await stream.write(Uint8Array.from(atob(item.b64), c => c.charCodeAt(0)))
        await stream.close()
      }
      return folder
    } })
  }, [
    (await officeFixtures())[0],
    { path: 'add.onnx', b64: Buffer.from(buildBinaryOnnxModel()).toString('base64') },
    { path: 'input.json', b64: Buffer.from(JSON.stringify({ X: tensor, Y: tensor })).toString('base64') },
  ])
  await page.getByRole('button', { name: '添加本地文件夹' }).click()
  await expect(page.getByRole('button', { name: '卸载 media', exact: true })).toBeVisible()
  await choosePermission(page, '工作区内修改')
  await send(page, 'Run the conversions')
  await expect.poll(() => results.length, { timeout: 125_000 }).toBeGreaterThanOrEqual(1)
  expect(results[0].text).toContain('%PDF')
  expect(results[0].text).toContain('pcm_s16le')
  await expect(page.getByText('Conversions done', { exact: true }).first()).toBeVisible()
  await choosePermission(page, '仅可查看')
  await send(page, 'Check write permissions')
  await expect.poll(() => results.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
  expect(results[1].text).toContain('EROFS')
  const actual = await page.evaluate(async () => {
    const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('media')
    const output = await folder.getDirectoryHandle('out')
    const read = async (name: string) => (await output.getFileHandle(name)).getFile()
    return {
      denied: await folder.getDirectoryHandle('denied').then(() => false, () => true),
      pdf: await (await read('demo.pdf')).slice(0, 4).text(),
      wav: await (await read('tone.wav')).slice(0, 4).text(),
      result: JSON.parse(await (await read('result.json')).text()).Z.data,
    }
  })
  expect(actual).toEqual({ denied: true, pdf: '%PDF', wav: 'RIFF', result: [2, 4, 6] })
})
