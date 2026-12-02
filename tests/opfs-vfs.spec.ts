import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect, chromium, webkit, devices, type Page } from '@playwright/test'
import { rolldown } from 'rolldown'

let server: Server
let origin: string

test.beforeAll(async () => {
  const bundle = await rolldown({ input: 'tests/fixtures/opfs-vfs-worker.ts', tsconfig: 'tsconfig.json', platform: 'browser' })
  const { output } = await bundle.generate({ format: 'es' })
  await bundle.close()
  const worker = output.find(entry => entry.type === 'chunk')!
  if (worker.imports.length > 0) throw new Error(`Unresolved worker imports: ${worker.imports.join(', ')}`)
  server = createServer((req, res) => {
    if (req.url === '/worker.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' }).end(worker.code)
    } else res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>OPFS test</title>')
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Test server did not bind TCP')
  origin = 'http://127.0.0.1:' + address.port
})

test.afterAll(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
})

function send(page: Page, op: string) {
  return page.evaluate(op => new Promise<{ value?: unknown; error?: string }>((resolve, reject) => {
    const scope = globalThis as typeof globalThis & { testWorker?: Worker }
    const worker = scope.testWorker ??= new Worker('/worker.js', { type: 'module' })
    worker.addEventListener('error', event => reject(new Error(event.message)), { once: true })
    worker.addEventListener('message', event => resolve(event.data), { once: true })
    worker.postMessage(op)
  }), op)
}

test('isolated OPFS worker streams 500 MiB and reloads the published file', async ({ browserName, channel }) => {
  test.setTimeout(120_000)
  const dir = await mkdtemp(join(tmpdir(), 'dsh-opfs-vfs-'))
  const context = await (browserName === 'webkit' ? webkit : chromium).launchPersistentContext(dir,
    browserName === 'webkit' ? devices['iPhone 13'] : { channel })
  try {
    const first = context.pages()[0] ?? await context.newPage()
    const second = await context.newPage()
    await Promise.all([first.goto(origin), second.goto(origin)])
    expect(await send(first, 'open')).toEqual({ value: 'opened' })
    expect(await send(second, 'open')).toEqual({ error: expect.stringContaining('Close the other tab') })
    expect(await send(first, 'write')).toEqual({ value: 'written' })
    expect(await send(first, 'close')).toEqual({ value: 'closed' })

    await first.reload()
    expect(await send(first, 'open')).toEqual({ value: 'opened' })
    const digest = createHash('sha256')
    const block = Buffer.alloc(1024 * 1024)
    for (let i = 0; i < 500; i++) digest.update(createHash('sha256').update(block.fill(i % 251)).digest())
    expect(await send(first, 'verify')).toEqual({
      value: { size: 500 * 1024 * 1024, config: 'boot config', digest: digest.digest('hex') },
    })
    expect(await send(first, 'close')).toEqual({ value: 'closed' })
  } finally {
    await context.close()
    await rm(dir, { force: true, recursive: true })
  }
})
