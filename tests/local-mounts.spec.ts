import { expect } from '@playwright/test'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { openPlugins, setExperimentalPlugin } from './plugins.ts'
import { readFileSync, mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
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
    const mount = { alias: 'docs', handle, id: '1' }
    const errno = async (op: () => unknown) => {
      try { await op() } catch (e) { return (e as { code: string }).code }
    }
    fs.set([mount])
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
    const exclusive = await errno(() => fs.publish(path, enc.encode('wrong'), true))
    const staleEdit = await errno(() => fs.publish(path, enc.encode('wrong'), false, {
      ino: BigInt(fs.identity(path)), size: 100n, mtimeMs: 0n,
    }))
    if (await text() !== truncated) throw Error('guarded write replaced an existing file')
    const escape = await errno(() => fs.create('/docs/../other'))
    const virtual = await errno(() => fs.mkdir('/other'))
    const original = FileSystemWritableFileStream.prototype.close
    FileSystemWritableFileStream.prototype.close = async function () {
      await this.abort()
      throw new DOMException('full', 'QuotaExceededError')
    }
    const failed = await errno(() => file.write!(0, enc.encode('no')))
    FileSystemWritableFileStream.prototype.close = original
    fs.set([{ ...mount, id: '2' }])
    const stale = await errno(() => file.write!(0, enc.encode('no')))
    const content = await text()
    await fs.remove(path, false)
    const missing = await errno(() => fs.snapshot(path))
    const listed = await fs.readdir('/')
    fs.set([mount])
    const getDir = handle.getDirectoryHandle.bind(handle)
    handle.getDirectoryHandle = async (...args) => {
      const dir = await getDir(...args)
      fs.set([])
      return dir
    }
    const unmounted = await errno(() => fs.publish('/docs/first/second/test', enc.encode('cancelled'), true))
    const second = await (await getDir('first')).getDirectoryHandle('second').then(() => true, () => false)
    if (second || unmounted !== 'ESTALE') throw Error('created a directory after unmount')
    return { overwritten, appended, truncated, collision, exclusive, staleEdit, escape, virtual, failed, stale, missing, content,
      listed: listed.map(x => x.name), removed: await errno(() => fs.getattr(path)) }
  }, source)
  expect(result).toEqual({ overwritten: '1x34', appended: '1x34AB', truncated: '1x3', collision: 'EEXIST', exclusive: 'EEXIST', staleEdit: 'ESTALE',
    escape: 'EINVAL', virtual: 'EROFS', failed: 'ENOSPC', stale: 'ESTALE', missing: 'ENOENT',
    content: '1x3', listed: ['docs'], removed: 'ENOENT' })
})

test('chrome-only: a real local folder can be read without granting writes', async ({ page, context }) => {
  const folder = mkdtempSync(join(tmpdir(), 'dsh-local-'))
  try {
    writeFileSync(join(folder, 'input.txt'), 'disk contents')
    await openPlugins(page)
    await setExperimentalPlugin(page, '本地文件夹', true)
    await page.getByRole('button', { name: '账号菜单' }).click()
    await page.getByRole('menuitem', { name: '设置', exact: true }).click()
    await page.getByRole('button', { name: '数据', exact: true }).click()
    // Drag a real temporary folder to acquire a read grant in headless Chrome.
    // Only the OS picker is substituted. The browser clones the handle into the Worker.
    await page.evaluate(() => {
      const chosen = Promise.withResolvers<FileSystemHandle | null>()
      Object.assign(window, { showDirectoryPicker: () => chosen.promise })
      window.addEventListener('dragover', event => event.preventDefault(), true)
      window.addEventListener('drop', event => {
        event.preventDefault()
        event.stopImmediatePropagation()
        const item = event.dataTransfer!.items[0] as DataTransferItem & { getAsFileSystemHandle(): Promise<FileSystemHandle> }
        chosen.resolve(item.getAsFileSystemHandle())
      }, { capture: true, once: true })
    })
    const cdp = await context.newCDPSession(page)
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
      await cdp.send('Input.dispatchDragEvent', { type, x: 20, y: 20, data: { items: [], files: [folder], dragOperationsMask: 1 } })
    }
    const add = page.getByRole('button', { name: '添加本地文件夹' })
    await expect(add).toHaveText('')
    await add.click({ timeout: 5000 })
    const name = basename(folder)
    const path = '/mnt/' + name
    await expect(page.getByText(name, { exact: true })).toBeVisible()
    await expect(page.getByText(path, { exact: true })).toHaveCount(0)
    const run = (command: string) => page.evaluate(command =>
      (window as any).__DSH_BROWSER__.vmExec('bash', ['-ec', command]), command)
    expect((await run('cat ' + path + '/input.txt')).stdout).toBe('disk contents')
    await expect(page.getByRole('dialog', { name: '恢复访问' })).toHaveCount(0)
    expect((await run('echo blocked > ' + path + '/new.txt')).exitCode).not.toBe(0)
    const prompt = page.getByRole('dialog', { name: '恢复访问' })
    await expect(prompt).toBeVisible({ timeout: 5000 })
    await expect(prompt).toContainText(name)
    await expect(prompt).not.toContainText('/mnt/')
    await prompt.getByRole('button', { name: '取消', exact: true }).last().click()
    await page.getByRole('button', { name: '卸载 ' + name }).click()
    await expect(page.getByText(name, { exact: true })).toHaveCount(0)
    expect(readdirSync(folder)).toEqual(['input.txt'])
  } finally { rmSync(folder, { recursive: true, force: true }) }
})
