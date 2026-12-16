import { expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { test } from './browser-fixture.ts'

test('chrome-only: mounted handles commit writes, reject stale descriptors and keep the root virtual', async ({ page }) => {
  const source = stripTypeScriptTypes(readFileSync('src/worker/mounts.ts', 'utf8'))
  await page.route('**/mount-test', route => route.fulfill({ contentType: 'text/html', body: '<title>Mount test</title>' }))
  await page.goto('/mount-test')
  const result = await page.evaluate(async code => {
    const { LocalMounts } = await import(URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))) as typeof import('../src/worker/mounts.ts')
    const fs = new LocalMounts()
    const root = await navigator.storage.getDirectory()
    const handle = await root.getDirectoryHandle('test', { create: true })
    const rw = { alias: 'docs', handle, writable: true, id: '1' }
    const errno = async (op: () => unknown) => {
      try { await op() } catch (e) { return (e as { code: string }).code }
    }
    fs.set([rw])
    const path = '/docs/x.txt'
    const file = await fs.create(path)
    const enc = new TextEncoder()
    await file.write!(0, enc.encode('1234'))
    await file.write!(1, enc.encode('x'))
    const text = () => handle.getFileHandle('x.txt').then(h => h.getFile()).then(f => f.text())
    const overwritten = await text()
    const append = await fs.open(path, { read: false, write: true, truncate: false, append: true })
    await Promise.all([append.write!(0, enc.encode('A')), append.write!(0, enc.encode('B'))])
    const appended = await text()
    await fs.setattr(path, { size: 3 })
    const truncated = await text()
    const collision = await errno(() => fs.create(path))
    const escape = await errno(() => fs.create('/docs/../other'))
    const virtual = await errno(() => fs.mkdir('/other'))
    const original = FileSystemWritableFileStream.prototype.close
    FileSystemWritableFileStream.prototype.close = async function () {
      await this.abort()
      throw new DOMException('full', 'QuotaExceededError')
    }
    const failed = await errno(() => file.write!(0, enc.encode('no')))
    FileSystemWritableFileStream.prototype.close = original
    fs.set([{ ...rw, writable: false, id: '2' }])
    const stale = await errno(() => file.write!(0, enc.encode('no')))
    const denied = await errno(() => fs.remove(path, false))
    const content = await text()
    const listed = await fs.readdir('/')
    fs.set([])
    return { overwritten, appended, truncated, collision, escape, virtual, failed, stale, denied, content,
      listed: listed.map(x => x.name), removed: await errno(() => fs.getattr(path)) }
  }, source)
  expect(result).toEqual({ overwritten: '1x34', appended: '1x34AB', truncated: '1x3', collision: 'EEXIST',
    escape: 'EINVAL', virtual: 'EROFS', failed: 'ENOSPC', stale: 'ESTALE', denied: 'EROFS',
    content: '1x3', listed: ['docs'], removed: 'ENOENT' })
})
