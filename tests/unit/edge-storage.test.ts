import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EdgeStorage, edgeMounts } from '../../src/worker/modules/edge/storage.ts'
import { OpfsVfs } from '../../src/worker/opfs-vfs.ts'
import { FakeOpfs } from './fixtures/fake-opfs.ts'

const work = '/workspaces/default'
const profile = '/root/.dsh/profiles/web'
const roots = [
  { path: work, writable: true },
  { path: profile, writable: false },
  { path: work + '/locked', writable: false },
]
const read = [true, true, false, false, false, false] // WASIX requests both rights for readFileSync.
const create = [true, true, true, false, true, false]
const bytes = (value: string) => new TextEncoder().encode(value)

describe('Edge.js host filesystem', () => {
  let disk: OpfsVfs
  let storage: EdgeStorage

  // Exercise the same SharedArrayBuffer and binary reply protocol as the SDK worker.
  async function rpc(mount: number, method: string, ...args: unknown[]) {
    const response = new SharedArrayBuffer(512 * 1024)
    await storage.respond({ type: 'wasmer-filesystem-rpc', mount, method, args, response, binary: true })
    const [state, length] = new Int32Array(response, 0, 2)
    const payload = new Uint8Array(response, 8, length).slice()
    if (state === 2) return payload
    expect(state).toBe(1)
    const result = JSON.parse(new TextDecoder().decode(payload))
    if (result.error) throw result.error
    return result.value
  }

  beforeEach(async () => {
    new FakeOpfs().install()
    disk = await OpfsVfs.open()
    disk.mkdirSync(work + '/locked', { recursive: true })
    disk.mkdirSync(profile, { recursive: true })
    storage = new EdgeStorage(disk, roots)
  })

  afterEach(async () => {
    storage.close()
    try { await disk.close() } finally { vi.unstubAllGlobals() }
  })

  it('only exposes granted roots through synthetic parent directories', async () => {
    disk.mkdirSync('/workspaces/other')
    disk.mkdirSync('/root/.dsh/profiles/private')
    expect(edgeMounts(roots)).toEqual(['/workspaces', '/root'])
    expect(() => edgeMounts([{ path: '/', writable: true }])).toThrow('EINVAL')
    expect(() => edgeMounts([{ path: work + '/..', writable: true }])).toThrow('EINVAL')
    expect(await rpc(1, 'readDir', '')).toMatchObject([{ name: 'default', kind: 'directory' }])
    expect(await rpc(2, 'stat', '.dsh')).toMatchObject({ kind: 'directory' })
    expect(await rpc(2, 'readDir', '.dsh/profiles')).toMatchObject([{ name: 'web' }])
    await expect(rpc(3, 'stat', '')).rejects.toMatchObject({ code: 'EACCES' })
    for (const name of ['other', 'default/../other', '/workspaces/default', 'default-evil']) {
      await expect(rpc(1, 'stat', name)).rejects.toMatchObject({ code: 'EACCES' })
    }
    await expect(rpc(1, 'remove', 'default')).rejects.toMatchObject({ code: 'EBUSY' })
    await expect(rpc(1, 'rename', 'default', 'default/subdir')).rejects.toMatchObject({ code: 'EBUSY' })
    await expect(rpc(1, 'mkdir', 'default/locked/new')).rejects.toMatchObject({ code: 'EACCES' })
  })

  it('checks both ends of symlinks, including nested directories and read-only profiles', async () => {
    await disk.promises.writeFile(profile + '/index.js', 'test')
    await disk.promises.writeFile('/workspaces/secret', 'private')
    disk.symlinkSync('../secret', work + '/outside')
    disk.symlinkSync('/workspaces', work + '/parent')
    disk.symlinkSync(profile, work + '/plugin')
    disk.symlinkSync(work, profile + '/work')
    disk.symlinkSync('loop', work + '/loop')
    expect(await rpc(1, 'readDir', 'default')).toMatchObject([{ name: 'locked' }, { name: 'plugin' }])
    await expect(rpc(1, 'stat', 'default/loop')).rejects.toMatchObject({ code: 'ELOOP' })
    await expect(rpc(1, 'open', 'default/outside', ...read)).rejects.toMatchObject({ code: 'EACCES' })
    await expect(rpc(0, 'open', 'realpath-' + encodeURIComponent(work + '/outside'))).rejects.toMatchObject({ code: 'EACCES' })
    await expect(rpc(1, 'open', 'default/parent/new', ...create)).rejects.toMatchObject({ code: 'EACCES' })
    await expect(rpc(1, 'open', 'default/plugin/index.js', ...create)).rejects.toMatchObject({ code: 'EACCES' })
    await expect(rpc(2, 'open', '.dsh/profiles/web/work/new', ...create)).rejects.toMatchObject({ code: 'EACCES' })
    await expect(rpc(1, 'rename', 'default/plugin/index.js', 'default/x')).rejects.toMatchObject({ code: 'EACCES' })
    await expect(rpc(1, 'setTimes', 'default/plugin/index.js', null, '1000')).rejects.toMatchObject({ code: 'EACCES' })
    const fd = await rpc(1, 'open', 'default/plugin/index.js', ...read)
    expect(await rpc(1, 'read', fd, 0, 32)).toEqual(bytes('test'))
    await expect(rpc(1, 'write', fd, 0, bytes('x'))).rejects.toMatchObject({ code: 'EBADF' })
    await expect(rpc(1, 'setLen', fd, 0)).rejects.toMatchObject({ code: 'EBADF' })
    await expect(rpc(1, 'setFileTimes', fd, null, '0')).rejects.toMatchObject({ code: 'EBADF' })
    await rpc(1, 'remove', 'default/outside')
    expect(await disk.promises.readFile('/workspaces/secret', 'utf8')).toBe('private')
  })

  it('shares links and executable modes without allowing writes to read-only targets', async () => {
    const operation = (...args: unknown[]) => rpc(0, 'write', 0, 0, bytes(JSON.stringify(args)))
    const cli = work + '/cli'
    const locked = work + '/locked/secret'
    await disk.promises.writeFile(cli, 'ok')
    await disk.promises.writeFile(locked, 'secret')
    await operation('link', work + '/bin', cli)
    await operation('symlink', work + '/alias', 'bin')
    await operation('chmod', work + '/alias', 0o755)
    expect(disk.readlinkSync(work + '/alias')).toBe('bin')
    const fd = await rpc(0, 'open', 'realpath-' + encodeURIComponent(work + '/alias'))
    expect(await rpc(0, 'read', fd, 0, 4096)).toEqual(bytes(work + '/bin'))
    await rpc(0, 'flush', fd)
    await rpc(0, 'close', fd)
    expect(Number(disk.statSync(cli).mode) & 0o777).toBe(0o755)
    expect(await disk.promises.readFile(work + '/alias', 'utf8')).toBe('ok')
    await operation('symlink', work + '/alias2', locked)
    await expect(operation('chmod', work + '/alias2', 0o777)).rejects.toMatchObject({ code: 'EACCES' })
    await expect(operation('link', work + '/copy', locked)).rejects.toMatchObject({ code: 'EACCES' })
    await expect(operation('symlink', locked + '-alias', cli)).rejects.toMatchObject({ code: 'EACCES' })
    await expect(operation('link', work + '/../copy', cli)).rejects.toMatchObject({ code: 'EINVAL' })
    await expect(operation('unlink', cli)).rejects.toMatchObject({ code: 'EINVAL' })
  })

  it('keeps descriptor identity across rename, unlink, and replacement, then releases it at teardown', async () => {
    const fd = await rpc(1, 'open', 'default/item', ...create)
    expect(await rpc(1, 'write', fd, 0, bytes('original'))).toBe(8)
    await rpc(1, 'rename', 'default/item', 'default/moved')
    await rpc(1, 'setLen', fd, 4)
    expect(await disk.promises.readFile(work + '/moved', 'utf8')).toBe('orig')
    await expect(rpc(2, 'close', fd)).rejects.toMatchObject({ code: 'EBADF' })
    await rpc(1, 'remove', 'default/moved')
    await disk.promises.writeFile(work + '/moved', 'replacement')
    expect(await rpc(1, 'read', fd, 0, 8)).toEqual(bytes('orig'))
    await rpc(1, 'close', fd)
    await rpc(1, 'close', fd)
    await expect(rpc(1, 'fileStat', fd)).rejects.toMatchObject({ code: 'EBADF' })
    const next = await rpc(1, 'open', 'default/moved', ...read)
    storage.close()
    await expect(rpc(1, 'read', next, 0, 16)).rejects.toMatchObject({ code: 'EBADF' })
    expect(await disk.promises.readFile(work + '/moved', 'utf8')).toBe('replacement')
  })

  it('persists path and descriptor timestamps at OPFS microsecond precision', async () => {
    const fd = await rpc(1, 'open', 'default/file', ...create)
    await rpc(1, 'setTimes', 'default/file', '1234567890', '9876543210')
    await rpc(1, 'rename', 'default/file', 'default/moved')
    await rpc(1, 'setFileTimes', fd, null, '1797001112223334999')
    expect(await rpc(1, 'fileStat', fd)).toMatchObject({ accessed: '1234567000', modified: '1797001112223334000' })
    await rpc(1, 'flush', fd)
    storage.close()
    await disk.close()
    disk = await OpfsVfs.open()
    expect(disk.statSync(work + '/moved', { bigint: true })).toMatchObject({
      atimeNs: 1234567000n, mtimeNs: 1797001112223334000n,
    })
  })

  it('rechecks a pending OPFS open after a symlink swap and after session closure', async () => {
    await disk.promises.writeFile('/workspaces/secret', 'private')
    const opening = rpc(1, 'open', 'default/item', ...create)
    disk.symlinkSync('/workspaces/secret', work + '/item')
    await expect(opening).rejects.toMatchObject({ code: 'EACCES' })
    expect(await disk.promises.readFile('/workspaces/secret', 'utf8')).toBe('private')
    const pending = rpc(1, 'open', 'default/late', ...create)
    storage.close()
    await expect(pending).rejects.toMatchObject({ code: 'EBADF' })
    expect(disk.existsSync(work + '/late')).toBe(false)
  })
})
