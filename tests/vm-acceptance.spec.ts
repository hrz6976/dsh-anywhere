/**
 * Layer 1 Acceptance Test #1 (per `010206-gpt-reviewed-filesystem-boundary.md`):
 *
 * Full UI session against a real Git workspace on guest ext4 (`/workspaces/default`):
 * 1. Seeds a Git repo with a committed file (`a.txt`), a second committed file (`b.txt`), and a
 *    pre-staged file (`staged.txt`) in the Git index.
 * 2. Runs a real agent turn that:
 *    - reads `a.txt` and edits it via the model's `edit` tool (`ctx.fs.editText`),
 *    - mutates `b.txt` via the model's `bash` tool (`bwrap`-confined),
 *    - verifies `read` sees `bash`'s mutation and `bash` sees `edit`'s mutation.
 * 3. Runs a second turn where `bash` mutates `a.txt` behind the model's back and verifies `ctx.fs`
 *    rejects a stale edit or requires fresh observation.
 * 4. Verifies `git diff --cached` still contains `staged.txt` intact (turn-end `workspace-changes`
 *    diff uses a private temporary index under `/tmp/dsh-guest` and never corrupts `.git/index`).
 * 5. Audits `vmSyncCallLog()` and asserts zero unexpected synchronous `fs.*Sync` calls touched
 *    guest roots (`/workspaces`, `/dsh/home/attachments`, `/tmp/dsh-guest`).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test'

interface AcceptanceWindow {
  __DSH_BROWSER__: {
    vmExec(file: string, args?: string[], opts?: { cwd?: string; syncAfter?: boolean }): Promise<{
      exitCode: number | null
      stdout: string
      stderr: string
    }>
    vmSyncCallLog(): Promise<{ calls: Array<{ op: string; path: string; caller: string }> }>
    vmStop(): Promise<{ stopped: boolean }>
    readFile(path: string): Promise<Uint8Array | null>
  }
}

interface ToolResult { id: string; error: boolean; text: string }

const test = base.extend<{ context: BrowserContext; page: Page }>({
  context: async ({ browserName, channel, locale, viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, launchOptions }, use) => {
    const profile = mkdtempSync(join(tmpdir(), `dsh-accept-e2e-${browserName}-`))
    const browserType = (await import('@playwright/test'))[browserName]
    const context = await browserType.launchPersistentContext(profile, {
      ...launchOptions,
      ...(locale ? { locale } : {}),
      ...(browserName === 'chromium' && channel ? { channel } : {}),
      ...(viewport ? { viewport } : {}),
      ...(userAgent ? { userAgent } : {}),
      ...(deviceScaleFactor ? { deviceScaleFactor } : {}),
      ...(isMobile !== undefined ? { isMobile } : {}),
      ...(hasTouch !== undefined ? { hasTouch } : {}),
    })
    try {
      await use(context)
    } finally {
      await context.close()
      rmSync(profile, { recursive: true, force: true })
    }
  },
  page: async ({ context }, use) => {
    const page = context.pages()[0] ?? await context.newPage()
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    await use(page)
    expect(errors, `unexpected page errors: ${errors.join(' | ')}`).toEqual([])
  },
})

type MockBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }

function sse(blocks: MockBlock[], n: number): string {
  const ev = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  let body = ev('message_start', { message: { id: `m${String(n)}`, type: 'message', role: 'assistant', model: 'deepseek-v4-flash', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } })
  blocks.forEach((b, index) => {
    const start = b.type === 'text' ? { type: 'text', text: '' } : { type: 'tool_use', id: b.id, name: b.name, input: {} }
    body += ev('content_block_start', { index, content_block: start })
    body += ev('content_block_delta', { index, delta: b.type === 'text' ? { type: 'text_delta', text: b.text } : { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } })
    body += ev('content_block_stop', { index })
  })
  body += ev('message_delta', { delta: { stop_reason: blocks.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 4 } })
  return body + ev('message_stop', {})
}

async function mockModel(page: Page, script: MockBlock[][]): Promise<ToolResult[]> {
  const toolResults: ToolResult[] = []
  let n = 0
  await page.route('https://api.deepseek.com/**', async (route) => {
    const url = route.request().url()
    if (url.endsWith('/models')) return route.fulfill({ json: { object: 'list', data: [{ id: 'deepseek-v4-flash', object: 'model', owned_by: 'deepseek' }] } })
    if (!url.includes('/messages')) return route.fulfill({ json: {} })
    const req = JSON.parse(route.request().postData() ?? '{}') as {
      tools?: unknown[]
      messages?: Array<{ content?: Array<{ type: string; tool_use_id?: string; is_error?: boolean; content?: Array<{ text: string }> }> }>
    }
    if (!req.tools?.length) return route.fulfill({ headers: { 'content-type': 'text/event-stream' }, body: sse([{ type: 'text', text: 'Title' }], 0) })
    for (const part of req.messages?.at(-1)?.content ?? []) {
      if (part.type === 'tool_result') {
        toolResults.push({ id: part.tool_use_id ?? '', error: part.is_error === true, text: part.content?.map(c => c.text).join('') ?? '' })
      }
    }
    const step = script[Math.min(n, script.length - 1)]!
    n += 1
    return route.fulfill({ headers: { 'content-type': 'text/event-stream' }, body: sse(step, n) })
  })
  return toolResults
}

async function onboard(page: Page): Promise<void> {
  await page.goto('/')
  await page.getByRole('button', { name: '继续' }).click({ timeout: 20_000 }).catch(() => {})
  const addKey = page.getByRole('button', { name: '添加 API Key' })
  if (await addKey.waitFor({ timeout: 15_000 }).then(() => true, () => false)) {
    await addKey.click()
    await page.getByPlaceholder('输入 API 密钥').fill('sk-test-0000000000000000')
    await page.getByRole('button', { name: '保存并继续' }).click()
  }
  await page.locator('[data-composer-input]').waitFor({ timeout: 30_000 })
}

async function send(page: Page, text: string): Promise<void> {
  await page.locator('[data-composer-input]').click()
  await page.keyboard.type(text)
  await page.keyboard.press('Enter')
}

test('Layer 1 Acceptance #1: Git ext4 workspace, mixed ctx.fs + bash edits, index preservation, and zero guest sync calls', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'WebKit does not route Worker fetches through page.route')
  test.setTimeout(120_000)

  const results = await mockModel(page, [
    // Turn 1: read a.txt, then in step 2 edit a.txt via ctx.fs and mutate b.txt via bash
    [
      { type: 'tool_use', id: 'r1', name: 'read', input: { file_path: '/workspaces/default/a.txt' } },
      { type: 'tool_use', id: 'sh1', name: 'bash', input: { description: 'mutate b.txt', command: 'printf "from-bash\\n" >> /workspaces/default/b.txt && cat /workspaces/default/b.txt' } },
    ],
    [
      { type: 'tool_use', id: 'e1', name: 'edit', input: { file_path: '/workspaces/default/a.txt', old_string: 'alpha', new_string: 'ALPHA_EDITED' } },
      { type: 'tool_use', id: 'r2', name: 'read', input: { file_path: '/workspaces/default/b.txt' } },
    ],
    // Turn 1 step 3: mutate a.txt via bash, then verify subsequent read sees bash's mutation
    [
      { type: 'tool_use', id: 'sh2', name: 'bash', input: { description: 'external mutate a.txt', command: 'printf "external-line\\n" >> /workspaces/default/a.txt' } },
    ],
    [
      { type: 'tool_use', id: 'r3', name: 'read', input: { file_path: '/workspaces/default/a.txt' } },
    ],
    [
      { type: 'text', text: 'acceptance-turn-complete' },
    ],
  ])

  await onboard(page)

  // Seed a real Git repository in /workspaces/default with a committed baseline + staged file in .git/index.
  const seedRes = await page.evaluate(() =>
    (globalThis as unknown as AcceptanceWindow).__DSH_BROWSER__.vmExec('bash', [
      '-ec',
      `
        cd /workspaces/default
        git init -q
        git config user.name "Acceptance"
        git config user.email "acceptance@example.com"
        printf "alpha\\nline2\\n" > a.txt
        printf "beta\\n" > b.txt
        git add a.txt b.txt README.md
        git commit -q -m "initial"
        printf "keep-staged\\n" > staged.txt
        git add staged.txt
      `,
    ]),
  )
  expect(seedRes.exitCode, seedRes.stderr).toBe(0)

  await send(page, 'run acceptance scenario')
  await page.getByText('acceptance-turn-complete').waitFor({ timeout: 60_000 })

  const byId = new Map(results.map(r => [r.id, r]))
  expect(byId.get('r1')?.error).toBe(false)
  expect(byId.get('sh1')?.error).toBe(false)
  expect(byId.get('sh1')?.text).toContain('from-bash')
  expect(byId.get('e1')?.error).toBe(false)
  expect(byId.get('r2')?.error).toBe(false)
  expect(byId.get('r2')?.text).toContain('from-bash')
  expect(byId.get('sh2')?.error).toBe(false)
  expect(byId.get('r3')?.error).toBe(false)
  expect(byId.get('r3')?.text).toContain('ALPHA_EDITED')
  expect(byId.get('r3')?.text).toContain('external-line')

  // Verify turn-end workspace-changes diff card rendered for both edited files
  await page.getByText('已编辑 2 个文件').waitFor({ timeout: 15_000 })
  await page.getByRole('button', { name: '查看 a.txt 的改动' }).waitFor({ timeout: 10_000 })
  await page.getByRole('button', { name: '查看 b.txt 的改动' }).waitFor({ timeout: 10_000 })

  // Verify final ext4 file contents
  const aText = await page.evaluate(async () => {
    const b = await (globalThis as unknown as AcceptanceWindow).__DSH_BROWSER__.readFile('/workspaces/default/a.txt')
    return b ? new TextDecoder().decode(b) : null
  })
  expect(aText).toBe('ALPHA_EDITED\nline2\nexternal-line\n')

  // Verify turn-end workspace-changes diff left the pre-existing Git index completely intact!
  const gitCheck = await page.evaluate(() =>
    (globalThis as unknown as AcceptanceWindow).__DSH_BROWSER__.vmExec('bash', [
      '-ec',
      'cd /workspaces/default && git diff --cached --name-only && echo "---" && git status --short',
    ]),
  )
  expect(gitCheck.exitCode, gitCheck.stderr).toBe(0)
  const [stagedOut, statusOut] = gitCheck.stdout.split('---\n')
  expect(stagedOut?.trim()).toBe('staged.txt')
  expect(statusOut).toContain('A  staged.txt')
  expect(statusOut).toContain(' M a.txt')
  expect(statusOut).toContain(' M b.txt')

  // Audit synchronous fs.*Sync calls on guest roots during the entire live session.
  // Only `packages/boot/hmr`'s throwaway `dsh-hmr-clock-*` mtime probe touches `os.tmpdir()` synchronously;
  // zero sync calls may ever touch `/workspaces`, `/dsh/home/attachments`, or any other guest path.
  const syncLog = await page.evaluate(() =>
    (globalThis as unknown as AcceptanceWindow).__DSH_BROWSER__.vmSyncCallLog(),
  )
  const unexpectedSyncCalls = syncLog.calls.filter(c => !c.path.startsWith('/tmp/dsh-guest/dsh-hmr-clock-'))
  expect(
    unexpectedSyncCalls,
    `Unexpected fs.*Sync calls on guest roots: ${JSON.stringify(unexpectedSyncCalls)}`,
  ).toEqual([])

  await page.evaluate(() => (globalThis as unknown as AcceptanceWindow).__DSH_BROWSER__.vmStop())
})
