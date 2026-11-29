/**
 * End-to-end checks for the built `dist/` in real browsers (Playwright).
 *
 *   npm run build && npm test                     # Chrome + WebKit (iPhone 13)
 *   E2E_ENGINES=chrome npm test                   # one engine
 *   E2E_ONLY=upload,search npm test               # some scenarios
 *
 * The model is a scripted Anthropic Messages mock installed with `page.route`, so no API key or
 * network access to DeepSeek is needed. WebKit does not route Worker requests through
 * `page.route`, so model-driven scenarios run in Chrome only; WebKit runs the boot/UI scenarios.
 *
 * Playwright is resolved from PLAYWRIGHT_ROOT, ../deepseek-harness or ../deepseek-harness-web.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const playwrightRoot = [process.env.PLAYWRIGHT_ROOT, join(ROOT, '../deepseek-harness'), join(ROOT, '../deepseek-harness-web')]
  .find(dir => dir && existsSync(join(dir, 'node_modules/playwright')))
if (!playwrightRoot) throw new Error('playwright not found; set PLAYWRIGHT_ROOT to a directory with node_modules/playwright')
const { chromium, webkit, devices } = createRequire(join(playwrightRoot, 'package.json'))('playwright')

const PORT = Number(process.env.E2E_PORT ?? 4319)
const BASE = `http://127.0.0.1:${PORT}/dsh/`
/** A non-loopback origin for this machine (GitHub Pages stand-in); Chrome is told to treat it as secure. */
const LAN_IP = Object.values(networkInterfaces()).flat().find(i => i?.family === 'IPv4' && !i.internal)?.address
const LAN_BASE = LAN_IP === undefined ? undefined : `http://${LAN_IP}:${PORT}/dsh/`
const engines = (process.env.E2E_ENGINES ?? 'chrome,webkit').split(',')
const only = process.env.E2E_ONLY?.split(',')

// ── scripted model ──────────────────────────────────────────────────────────
const sse = (blocks, n) => {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  let body = ev('message_start', { message: { id: `m${n}`, type: 'message', role: 'assistant', model: 'deepseek-v4-flash', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } })
  blocks.forEach((b, index) => {
    const start = b.type === 'text' ? { type: 'text', text: '' } : { type: 'tool_use', id: b.id, name: b.name, input: {} }
    body += ev('content_block_start', { index, content_block: start })
    body += ev('content_block_delta', { index, delta: b.type === 'text' ? { type: 'text_delta', text: b.text } : { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } })
    body += ev('content_block_stop', { index })
  })
  body += ev('message_delta', { delta: { stop_reason: blocks.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 4 } })
  return body + ev('message_stop', {})
}

/** Route the DeepSeek API to a script; returns the tool results the model was sent back. */
async function mockModel(page, script) {
  const toolResults = []
  let n = 0
  await page.route('https://api.deepseek.com/**', async (route) => {
    const url = route.request().url()
    if (url.endsWith('/models')) return route.fulfill({ json: { object: 'list', data: [{ id: 'deepseek-v4-flash', object: 'model', owned_by: 'deepseek' }] } })
    if (!url.includes('/messages')) return route.fulfill({ json: {} })
    const req = JSON.parse(route.request().postData() ?? '{}')
    if (!req.tools?.length) return route.fulfill({ headers: { 'content-type': 'text/event-stream' }, body: sse([{ type: 'text', text: 'Title' }], 0) })
    for (const part of req.messages.at(-1)?.content ?? []) {
      if (part.type === 'tool_result') toolResults.push({ id: part.tool_use_id, error: part.is_error === true, text: part.content?.map(c => c.text).join('') ?? '' })
    }
    const step = script[Math.min(n, script.length - 1)]
    n += 1
    return route.fulfill({ headers: { 'content-type': 'text/event-stream' }, body: sse(step, n) })
  })
  return toolResults
}

async function onboard(page) {
  await page.goto(BASE)
  await page.getByRole('button', { name: '继续' }).click({ timeout: 20_000 }).catch(() => {})
  // WebKit under Playwright can keep OPFS across fresh profiles; a key saved earlier skips onboarding.
  const addKey = page.getByRole('button', { name: '添加 API Key' })
  if (await addKey.waitFor({ timeout: 15_000 }).then(() => true, () => false)) {
    await addKey.click()
    await page.getByPlaceholder('输入 API 密钥').fill('sk-test-0000000000000000')
    await page.getByRole('button', { name: '保存并继续' }).click()
  }
  await page.locator('[data-composer-input]').waitFor()
}

async function send(page, text) {
  await page.locator('[data-composer-input]').click()
  await page.keyboard.type(text)
  await page.keyboard.press('Enter')
}

async function waitForResults(results, count, timeout = 20_000) {
  const start = Date.now()
  while (results.length < count) {
    if (Date.now() - start > timeout) throw new Error(`expected ${String(count)} tool results, got ${JSON.stringify(results)}`)
    await new Promise(r => setTimeout(r, 200))
  }
}

const browserApi = (page, fn, arg) => page.evaluate(fn, arg)
const readText = (page, path) => browserApi(page, async (p) => {
  const bytes = await globalThis.__DSH_BROWSER__.readFile(p)
  return bytes === null ? null : new TextDecoder().decode(bytes)
}, path)

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function choosePermission(page, label) {
  await page.getByRole('button', { name: /工作区内修改|仅可查看|完全权限/ }).first().click()
  await page.getByText(label, { exact: true }).last().click()
  if (label === '完全权限') {
    await page.getByText('我已了解风险，并愿意继续').click()
    await page.getByRole('button', { name: '启用完全权限' }).click()
  }
}

// ── scenarios ───────────────────────────────────────────────────────────────
const SCENARIOS = {
  async boot(page, { engine }) {
    await page.goto(BASE)
    await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })
    const polyfilled = await page.evaluate(() => typeof Symbol.dispose === 'symbol' && typeof Symbol.asyncDispose === 'symbol')
    assert(polyfilled, 'Symbol.dispose/asyncDispose missing on the page')
    const status = await browserApi(page, () => globalThis.__DSH_BROWSER__.storageStatus())
    assert(status.backend === 'opfs', `expected OPFS storage on ${engine}, got ${status.backend}`)
  },

  async turn(page) {
    const results = await mockModel(page, [[{ type: 'text', text: 'Hello from mock' }]])
    await onboard(page)
    await send(page, 'hello')
    await page.getByText('Hello from mock').first().waitFor({ timeout: 20_000 })
    assert(results.length === 0, 'no tools expected')
  },

  async upload(page) {
    await onboard(page)
    await page.locator('[data-composer-input]').locator('xpath=ancestor::*[.//button][2]').getByRole('button').first().click()
    const chooser = page.waitForEvent('filechooser')
    await page.getByText('文件', { exact: true }).click()
    const file = join(mkdtempSync(join(tmpdir(), 'dsh-e2e-')), 'note.txt')
    writeFileSync(file, 'upload body\n')
    await (await chooser).setFiles(file)
    await page.getByText('note.txt').first().waitFor()
    await page.waitForTimeout(2500)
    assert(!(await page.getByText('上传失败').count()), 'composer upload failed')
  },

  async search(page) {
    const results = await mockModel(page, [[
      { type: 'tool_use', id: 'glob', name: 'glob', input: { pattern: '**/*.md' } },
      { type: 'tool_use', id: 'grep', name: 'grep', input: { pattern: 'brow(ser)?', include: '*.md' } },
    ], [{ type: 'text', text: 'done' }]])
    await onboard(page)
    await browserApi(page, () => globalThis.__DSH_BROWSER__.importFiles([{ path: 'docs/a.md', bytes: new TextEncoder().encode('in a browser\n') }]))
    await send(page, 'search')
    await waitForResults(results, 2)
    const [glob, grep] = results
    assert(!glob.error && glob.text.includes('docs/a.md'), `glob: ${glob.text}`)
    assert(!grep.error && grep.text.includes('docs/a.md') && grep.text.includes('Line 1'), `grep: ${grep.text}`)
  },

  async permissions(page) {
    const cases = [['仅可查看', false, false], ['工作区内修改', true, false], ['完全权限', true, true]]
    for (const [mode, inside, outside] of cases) {
      await page.unrouteAll()
      const tag = String(cases.findIndex(c => c[0] === mode))
      const results = await mockModel(page, [[
        { type: 'tool_use', id: 'w-in', name: 'write', input: { file_path: `/dsh/home/workspaces/default/p${tag}.txt`, content: 'x\n' } },
        { type: 'tool_use', id: 'w-out', name: 'write', input: { file_path: `/dsh/home/p${tag}.txt`, content: 'x\n' } },
        { type: 'tool_use', id: 'sh', name: 'bash', input: { description: 't', command: `touch /dsh/home/workspaces/default/b${tag}.txt; touch /dsh/home/b${tag}.txt` } },
      ], [{ type: 'text', text: 'done' }]])
      if (tag === '0') await onboard(page)
      else await page.getByText('新会话', { exact: true }).first().click()
      await choosePermission(page, mode)
      await send(page, `perm ${mode}`)
      await waitForResults(results, 3)
      const got = {
        inside: (await readText(page, `/dsh/home/workspaces/default/p${tag}.txt`)) !== null,
        outside: (await readText(page, `/dsh/home/p${tag}.txt`)) !== null,
        bashInside: (await readText(page, `/dsh/home/workspaces/default/b${tag}.txt`)) !== null,
        bashOutside: (await readText(page, `/dsh/home/b${tag}.txt`)) !== null,
      }
      assert(got.inside === inside && got.bashInside === inside, `${mode}: workspace writes ${JSON.stringify(got)}`)
      assert(got.outside === outside && got.bashOutside === outside, `${mode}: outside writes ${JSON.stringify(got)}`)
    }
  },

  async settings(page, { engine }) {
    await onboard(page)
    // Phone layout: the sidebar (with 更多 / Settings) is collapsed behind its toggle.
    if (engine === 'webkit') await page.getByRole('button', { name: '打开侧边栏' }).last().click()
    await page.getByText('更多').last().click()
    await page.getByText('设置', { exact: true }).click()
    await page.getByText('浏览器存储').first().waitFor()
    for (const text of ['导入到工作区', '导出工作区', '清空浏览器数据']) await page.getByText(text).first().waitFor()
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: '下载 ZIP' }).click()
    assert((await download).suggestedFilename() === 'dsh-workspace.zip', 'export filename')
  },

  async defaultWorkspace(page) {
    await onboard(page)
    assert((await readText(page, '/dsh/home/workspaces/default/README.md'))?.includes('~/workspaces/default'), 'default workspace README missing')
    const doc = JSON.parse(await readText(page, '/dsh/home/storages/workspace.json'))
    const paths = Object.values(doc.tables.workspaces).map(w => w.path)
    assert(paths.includes('/dsh/home/workspaces/default'), `registered workspaces: ${paths.join(', ')}`)
  },

  async filesMenu(page) {
    await onboard(page)
    await send(page, 'hi')
    // Open the right sidebar's Files tab, then right-click its path header (the session's directory).
    await page.getByRole('button', { name: /会话面板|侧边栏|sidebar/i }).last().click().catch(() => {})
    await page.getByText('工作区文件', { exact: true }).click()
    await page.locator('[data-files-path]').first().waitFor({ timeout: 15_000 })
    await page.locator('[data-files-path]').first().click({ button: 'right' })
    await page.getByText('下载为 ZIP').waitFor({ timeout: 10_000 })
    const download = page.waitForEvent('download')
    await page.getByText('下载为 ZIP').click()
    assert((await download).suggestedFilename() === 'default.zip', 'folder ZIP name')
    await page.locator('[data-files-path]').first().click({ button: 'right' })
    const chooser = page.waitForEvent('filechooser')
    await page.getByText('上传文件到此处…').click()
    const file = join(mkdtempSync(join(tmpdir(), 'dsh-e2e-')), 'menu.txt')
    writeFileSync(file, 'via menu\n')
    await (await chooser).setFiles(file)
    await page.waitForTimeout(1500)
    assert((await readText(page, '/dsh/home/workspaces/default/menu.txt')) === 'via menu\n', 'menu upload did not land in the folder')
  },

  async terminal(page) {
    await onboard(page)
    await page.getByRole('button', { name: /收起侧边栏|展开侧边栏|侧边栏/ }).last().click().catch(() => {})
    await page.getByRole('button', { name: '新建终端 在会话工作区运行命令' }).click()
    await page.getByText('browser shell').waitFor({ timeout: 15_000 })
    await page.locator('.xterm-helper-textarea').first().focus()
    await page.keyboard.type('echo term-ok > term.txt && cat term.txt')
    await page.keyboard.press('Enter')
    await page.getByText(/^term-ok$/).first().waitFor({ timeout: 10_000 })
    assert((await readText(page, '/dsh/home/workspaces/default/term.txt')) === 'term-ok\n', 'terminal command did not run in the workspace')
  },

  async shellFeatures(page) {
    const results = await mockModel(page, [[
      { type: 'tool_use', id: 'loop', name: 'bash', input: { description: 't', command: "for i in 1 2 3; do echo $i; done | awk '{s+=$1} END {print s}'" } },
    ], [{ type: 'text', text: 'done' }]])
    await onboard(page)
    await send(page, 'loop')
    await waitForResults(results, 1)
    assert(!results[0].error && results[0].text.trim().startsWith("6"), `bash loop+jq: ${JSON.stringify(results[0])}`)
  },

  async curl(page) {
    const results = await mockModel(page, [[
      { type: 'tool_use', id: 'c', name: 'bash', input: { description: 't', command: 'curl -sS -o /dev/null -w "%{http_code}" https://api.github.com/zen' } },
    ], [{ type: 'text', text: 'done' }]])
    await onboard(page)
    await send(page, 'curl')
    await waitForResults(results, 1)
    assert(results[0].text.includes('200'), `curl: ${JSON.stringify(results[0])}`)
  },

  async python(page) {
    const script = 'printf "import json, numpy as np\\nopen(\'py.json\',\'w\').write(json.dumps({\'s\': int(np.arange(5).sum())}))\\n" > t.py && python3 t.py && cat py.json && pip install tabulate >/dev/null && python3 -c "import tabulate; print(\'tab-ok\')"'
    const results = await mockModel(page, [[{ type: 'tool_use', id: 'py', name: 'bash', input: { description: 't', command: script } }], [{ type: 'text', text: 'done' }]])
    await onboard(page)
    await send(page, 'python')
    await waitForResults(results, 1, 120_000)
    assert(results[0].text.includes('{"s": 10}') && results[0].text.includes('tab-ok'), `python: ${JSON.stringify(results[0])}`)
  },

  async pdftotext(page) {
    const pdf = readFileSync(join(ROOT, 'tests/fixtures-sample-pdf.b64'), 'utf8')
    const results = await mockModel(page, [[{ type: 'tool_use', id: 'pdf', name: 'bash', input: { description: 't', command: 'pdftotext -f 2 sample.pdf - && pdftotext sample.pdf && grep -c page sample.txt' } }], [{ type: 'text', text: 'done' }]])
    await onboard(page)
    await browserApi(page, (b64) => globalThis.__DSH_BROWSER__.importFiles([{ path: 'sample.pdf', bytes: Uint8Array.from(atob(b64), c => c.charCodeAt(0)) }]), pdf)
    await send(page, 'pdf')
    await waitForResults(results, 1, 60_000)
    assert(results[0].text.includes('Second page text') && !results[0].text.includes('Hello from page one\n\f') && results[0].text.endsWith("2\n"), `pdftotext: ${JSON.stringify(results[0])}`)
  },

  async gitPermissions(page) {
    const commit = 'git init -q .; git add -A && git -c user.name=t -c user.email=t@t commit -q -m c && git log --oneline | wc -l'
    const results = await mockModel(page, [[
      { type: 'tool_use', id: 'g', name: 'bash', input: { description: 't', command: commit } },
    ], [{ type: 'text', text: 'done' }]])
    await onboard(page)
    await choosePermission(page, '仅可查看')
    await send(page, 'commit read-only')
    await waitForResults(results, 1)
    assert(results[0].text.includes('EACCES') || results[0].text.includes('denied'), `read-only git must be denied: ${JSON.stringify(results[0])}`)
    assert((await readText(page, '/dsh/home/workspaces/default/.git/HEAD')) === null, 'read-only git created .git')
  },

  async gitTerminal(page) {
    await onboard(page)
    await page.getByRole('button', { name: /收起侧边栏|展开侧边栏|侧边栏/ }).last().click().catch(() => {})
    await page.getByRole('button', { name: '新建终端 在会话工作区运行命令' }).click()
    await page.getByText('browser shell').waitFor({ timeout: 15_000 })
    await page.locator('.xterm-helper-textarea').first().focus()
    await page.keyboard.type('git init -q && git config user.name T && git config user.email t@t && git add -A && git commit -q -m first && git log --oneline')
    await page.keyboard.press('Enter')
    await page.getByText(/[0-9a-f]{7} first/).waitFor({ timeout: 15_000 })
  },

  async persistence(page) {
    await onboard(page)
    await browserApi(page, () => globalThis.__DSH_BROWSER__.importFiles([{ path: 'keep.txt', bytes: new TextEncoder().encode('kept\n') }]))
    await page.reload()
    await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })
    assert((await readText(page, '/dsh/home/workspaces/default/keep.txt')) === 'kept\n', 'workspace file lost on reload')
    await page.waitForTimeout(3000)
    assert(await page.getByRole('button', { name: '添加 API Key' }).count() === 0, 'API key lost on reload')
  },

  async signIn(page, { context }) {
    await page.goto(BASE)
    await page.getByRole('button', { name: '继续' }).click({ timeout: 20_000 }).catch(() => {})
    const popup = context.waitForEvent('page', { timeout: 20_000 })
    await page.getByRole('button', { name: '登录', exact: true }).click()
    const authorize = await popup
    await authorize.waitForURL(/^https:\/\/platform\.deepseek\.com\//, { timeout: 20_000 }).catch(() => {})
    assert(authorize.url().startsWith('https://platform.deepseek.com/'), `authorize page ${authorize.url()}`)
    await authorize.close()
    // A forged callback must reach the account plugin and be refused on its state.
    const callback = await context.newPage()
    await callback.goto(`http://127.0.0.1:${PORT}/oauth/callback?code=fake&state=forged`)
    await callback.getByText(/state mismatch/).waitFor({ timeout: 10_000 })
  },

  async signInPaste(page, { context }) {
    if (LAN_BASE === undefined) { console.log('  (skipped: no LAN address)'); return }
    // The relay only admits GitHub Pages and loopback origins; present the LAN page as loopback.
    await page.route(/^https:\/\/dsh-cors-relay\.1919114\.xyz\//, async (route) => {
      const response = await route.fetch({ headers: { ...route.request().headers(), origin: `http://127.0.0.1:${String(PORT)}` } })
      await route.fulfill({ response, headers: { ...response.headers(), 'access-control-allow-origin': new URL(LAN_BASE).origin } })
    })
    await page.goto(LAN_BASE)
    await page.getByRole('button', { name: '继续' }).click({ timeout: 20_000 }).catch(() => {})
    const popup = context.waitForEvent('page', { timeout: 20_000 })
    await page.getByRole('button', { name: '登录', exact: true }).click({ timeout: 20_000 })
    const authorize = await popup
    await authorize.waitForURL(/^https:\/\/platform\.deepseek\.com\//, { timeout: 20_000 })
    await authorize.close()
    const modal = page.getByRole('dialog', { name: '完成 DeepSeek 登录' })
    await modal.waitFor({ timeout: 10_000 })
    await modal.getByRole('textbox').fill('http://127.0.0.1:41917/oauth/callback?code=fake&state=forged')
    await modal.getByRole('button', { name: '完成登录' }).click()
    await modal.getByText(/state mismatch/).waitFor({ timeout: 10_000 })
  },
}

// Scenarios that need the scripted model (Worker request interception) or the live sign-in page.
const CHROME_ONLY = new Set(['turn', 'search', 'permissions', 'filesMenu', 'terminal', 'shellFeatures', 'curl', 'python', 'pdftotext', 'gitPermissions', 'gitTerminal', 'signIn', 'signInPaste'])

// ── runner ──────────────────────────────────────────────────────────────────
const server = spawn(process.execPath, [join(ROOT, 'scripts/serve.mjs')], { env: { ...process.env, PORT: String(PORT), BASE_PREFIX: '/dsh', HOST: '0.0.0.0' }, stdio: 'ignore' })
await new Promise(r => setTimeout(r, 600))

let failed = 0
try {
  for (const engine of engines) {
    for (const [name, run] of Object.entries(SCENARIOS)) {
      if (only && !only.includes(name)) continue
      if (engine !== 'chrome' && CHROME_ONLY.has(name)) continue
      const profile = mkdtempSync(join(tmpdir(), `dsh-e2e-${engine}-`))
      const context = engine === 'webkit'
        ? await webkit.launchPersistentContext(profile, { ...devices['iPhone 13'] })
        : await chromium.launchPersistentContext(profile, {
          channel: process.env.CHROME_CHANNEL ?? 'chrome', viewport: { width: 1280, height: 800 },
          args: LAN_IP === undefined ? [] : [`--unsafely-treat-insecure-origin-as-secure=http://${LAN_IP}:${String(PORT)}`],
        })
      const page = context.pages()[0] ?? await context.newPage()
      const errors = []
      page.on('pageerror', e => errors.push(e.message))
      const started = Date.now()
      try {
        // Playwright's WebKit can keep OPFS across fresh profiles: start every scenario empty.
        if (engine === 'webkit') {
          await page.goto(BASE)
          await page.waitForFunction(() => globalThis.__DSH_BROWSER__ !== undefined, null, { timeout: 30_000 })
          await page.waitForTimeout(1500)
          await page.evaluate(() => globalThis.__DSH_BROWSER__.resetStorage())
        }
        await run(page, { engine, context })
        assert(errors.length === 0, `page errors: ${errors.join(' | ')}`)
        console.log(`✓ ${engine} ${name} (${String(Date.now() - started)} ms)`)
      } catch (error) {
        failed += 1
        const shot = join(ROOT, `test-results-${engine}-${name}.png`)
        await page.screenshot({ path: shot }).catch(() => {})
        console.log(`✗ ${engine} ${name}: ${error instanceof Error ? error.message : String(error)}\n  screenshot: ${shot}`)
      } finally {
        await context.close()
        rmSync(profile, { recursive: true, force: true })
      }
    }
  }
} finally {
  server.kill()
}
process.exit(failed === 0 ? 0 : 1)
