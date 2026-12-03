import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryVfs } from '../../vendor/deepseek-harness/packages/experimental/webworker-runtime/src/storage/memory.ts'
import { createCompositeVfs } from '../../src/worker/composite-vfs.ts'
import { DSH_HOME, DSH_ROOT, HOST_TMP, OpfsVfs, USER_HOME } from '../../src/worker/opfs-vfs.ts'
import { mountReadOnlyVfs } from '../../src/worker/vm/vfs-9p.ts'

class FakeFile {
  bytes = new Uint8Array()
  locked = false

  constructor(readonly name: string, private readonly device: FakeOpfs) {}

  async getFile(): Promise<Blob> { return new Blob([this.bytes]) }

  async createSyncAccessHandle() {
    if (this.locked) throw new DOMException('file is locked', 'NoModificationAllowedError')
    this.locked = true
    this.device.open++
    this.device.peak = Math.max(this.device.peak, this.device.open)
    return {
      truncate: (size: number) => {
        const bytes = new Uint8Array(size)
        bytes.set(this.bytes.subarray(0, size))
        this.bytes = bytes
      },
      read: (target: Uint8Array, { at }: { at: number }) => {
        const source = this.bytes.subarray(at, at + target.length)
        target.set(source)
        return source.length
      },
      write: (bytes: Uint8Array, { at }: { at: number }) => {
        if (this.device.failManifest && this.name.startsWith('meta-')) {
          throw new DOMException('quota exceeded during manifest write', 'QuotaExceededError')
        }
        if (bytes.length + at > this.bytes.length) {
          const enlarged = new Uint8Array(bytes.length + at)
          enlarged.set(this.bytes)
          this.bytes = enlarged
        }
        this.bytes.set(bytes, at)
        return bytes.length
      },
      flush: () => {},
      close: () => { this.locked = false; this.device.open-- },
    }
  }
}

class FakeDirectory {
  files = new Map<string, FakeFile>()
  dirs = new Map<string, FakeDirectory>()

  constructor(private readonly device: FakeOpfs) {}

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeDirectory> {
    if (!this.dirs.has(name) && options?.create) this.dirs.set(name, new FakeDirectory(this.device))
    return this.dirs.get(name) ?? this.notFound()
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FakeFile> {
    if (!this.files.has(name) && options?.create) this.files.set(name, new FakeFile(name, this.device))
    return this.files.get(name) ?? this.notFound()
  }

  async *keys(): AsyncIterable<string> { yield* this.files.keys() }

  async removeEntry(name: string): Promise<void> {
    if (this.files.get(name)?.locked) throw new DOMException('file is locked', 'NoModificationAllowedError')
    if (!this.files.delete(name) && !this.dirs.delete(name)) this.notFound()
  }

  private notFound(): never { throw new DOMException('absent', 'NotFoundError') }
}

class FakeOpfs {
  root = new FakeDirectory(this)
  open = 0
  peak = 0
  failManifest = false
  private locked = false

  install(): void {
    vi.stubGlobal('navigator', {
      storage: { getDirectory: async () => this.root },
      locks: {
        // A held lock behaves as if the caller's wait timed out.
        request: async (_key: string, _options: unknown, cb: (lock: object) => Promise<void>) => {
          if (this.locked) throw new DOMException('lock wait timed out', 'TimeoutError')
          this.locked = true
          try { await cb({}) }
          finally { this.locked = false }
        },
      },
    })
  }

  get blobs(): FakeDirectory { return this.root.dirs.get('dsh-fs-v1')!.dirs.get('blobs')! }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('OPFS filesystem', () => {
  it('keeps file identity through publish, rename and unlink while open', async () => {
    const device = new FakeOpfs()
    device.install()
    const vfs = await OpfsVfs.open()
    try {
      const path = '/workspaces/staging'
      const alias = '/workspaces/final'
      const dest = '/workspaces/renamed'
      const file = await vfs.promises.open(path, 'wx+', 0o600)
      const events = vi.fn()
      vfs.subscribe(events)
      await file.writeFile('a')
      vfs.linkSync(path, alias)
      expect((vfs.statSync(alias, { bigint: true }) as { nlink: bigint }).nlink).toBe(2n)
      expect(vfs.statSync(path).ino).toBe(vfs.statSync(alias).ino)
      expect(device.blobs.files.size).toBe(1)
      vfs.unlinkSync(path)
      vfs.renameSync(alias, dest)
      await file.writeFile('b')
      await expect(vfs.promises.readFile(dest, 'utf8')).resolves.toBe('ab')
      expect(events.mock.lastCall![0]).toEqual({ kind: 'write', path: dest, mode: 0o600, entryChanged: false })
      vfs.unlinkSync(dest)
      await file.writeFile('c')
      await expect(file.stat()).resolves.toMatchObject({ size: 3 })
      expect(device.blobs.files.size).toBe(1)
      await file.close()
      await vfs.flush()
      expect(device.blobs.files.size).toBe(0)
    } finally { await vfs.close() }
  })

  it('keeps open descriptors live while bounding open OPFS handles', async () => {
    const device = new FakeOpfs()
    device.install()
    const store = await OpfsVfs.open()
    const held = await store.promises.open('/workspaces/pinned', 'a+')
    try {
      for (let i = 0; i < 150; i++) await store.promises.writeFile('/workspaces/item-' + i, 'x')
      await held.write('large')
      await store.flush()
      expect(device.peak).toBeLessThanOrEqual(128)
      await expect(store.promises.readFile('/workspaces/item-0', 'utf8')).resolves.toBe('x')
      await expect(store.promises.readFile('/workspaces/pinned', 'utf8')).resolves.toBe('large')
    } finally {
      await held.close()
      await store.close()
    }
    expect(device.open).toBe(0)
  })

  it('reports a torn manifest write and removes the orphan on restart', async () => {
    const device = new FakeOpfs()
    device.install()
    const store = await OpfsVfs.open()
    await store.promises.writeFile(DSH_HOME + '/config', 'durable')
    await store.flush()
    await store.promises.writeFile('/workspaces/interrupted', 'not in the committed namespace')
    device.failManifest = true
    await expect(store.close()).rejects.toMatchObject({ name: 'QuotaExceededError' })
    expect(device.blobs.files.size).toBe(2)
    device.failManifest = false
    const restarted = await OpfsVfs.open()
    try {
      expect(restarted.readFileSync(DSH_HOME + '/config', 'utf8')).toBe('durable')
      expect(restarted.existsSync('/workspaces/interrupted')).toBe(false)
      expect(device.blobs.files.size).toBe(1)
    } finally { await restarted.close() }
  })

  it('keeps shared roots visible, preloads config, enforces RO image, and clears /tmp on boot', async () => {
    const device = new FakeOpfs()
    device.install()
    const store = await OpfsVfs.open()
    const image = new MemoryVfs()
    image.seed(DSH_ROOT + '/bundles/example', 'image')
    image.seedDirectory(DSH_ROOT + '/tmp')
    image.seedDirectory(DSH_ROOT + '/workspace')
    const vfs = createCompositeVfs(image, store)
    const events = vi.fn()
    vfs.subscribe(events)
    await vfs.promises.writeFile(DSH_HOME + '/cordis.patch.yml', '[]')
    await vfs.promises.writeFile(USER_HOME + '/.gitconfig', '[user]\nname = test\n')
    await vfs.promises.writeFile(HOST_TMP + '/scratch', 'temp')
    await vfs.promises.writeFile('/workspaces/item', 'workspace')
    await store.flush()
    // `/tmp` stays RAM-only: only the 3 persistent files create OPFS blobs.
    expect(device.blobs.files.size).toBe(3)
    expect(vfs.readdirSync('/')).toEqual(['opt', 'root', 'tmp', 'workspaces'])
    expect(vfs.readdirSync(DSH_ROOT)).toEqual(['bundles'])
    expect(vfs.readdirSync(USER_HOME)).toEqual(['.dsh', '.gitconfig'])
    expect(vfs.readdirSync(HOST_TMP)).toEqual(['scratch'])
    expect(vfs.readdirSync('/workspaces')).toEqual(['item'])
    expect(() => vfs.mkdirSync(DSH_ROOT + '/other')).toThrow(expect.objectContaining({ code: 'EROFS' }))
    expect(() => vfs.writeFileSync('/stray', 'nope')).toThrow(expect.objectContaining({ code: 'EROFS' }))
    expect(() => vfs.openFileSync(DSH_ROOT + '/bundles/example', 'r+')).toThrow(expect.objectContaining({ code: 'EROFS' }))
    expect(() => vfs.renameSync('/workspaces/item', DSH_ROOT + '/bundles/example')).toThrow(expect.objectContaining({ code: 'EXDEV' }))
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ path: '/workspaces/item' }))
    await expect(OpfsVfs.open()).rejects.toThrow('Close the other tab')
    await store.close()

    const restarted = await OpfsVfs.open()
    try {
      expect(restarted.readFileSync(DSH_HOME + '/cordis.patch.yml', 'utf8')).toBe('[]')
      expect(restarted.readdirSync(HOST_TMP)).toEqual([])
      expect(() => restarted.readFileSync('/workspaces/item')).toThrow(expect.objectContaining({ code: 'ERR_DSH_VFS_DEFERRED' }))
      await expect(restarted.promises.readFile('/workspaces/item', 'utf8')).resolves.toBe('workspace')
      await expect(restarted.promises.readFile(USER_HOME + '/.gitconfig', 'utf8')).resolves.toBe('[user]\nname = test\n')
    } finally { await restarted.close() }
  })

  it('serves the runtime image read-only over 9p including deferred lazy files', async () => {
    const image = new MemoryVfs()
    image.seed(DSH_ROOT + '/config/vfs-manifest.json', '{"ok":true}')
    const payload = new TextEncoder().encode('lazy-body')
    const { packTar } = await import('../../vendor/deepseek-harness/packages/experimental/webworker-runtime/src/storage/tar.ts')
    image.deferArchive({
      name: 'lazy/sample.tar.gz',
      root: DSH_ROOT,
      files: [{ path: 'node_modules/pkg/lazy.txt', size: payload.length }],
      load: async () => packTar({ 'node_modules/pkg/lazy.txt': payload }),
    })
    const ro = mountReadOnlyVfs(image, DSH_ROOT)
    expect((await ro.readdir('/')).map(e => e.name)).toEqual(['config', 'node_modules'])
    expect((await ro.getattr('/node_modules/pkg/lazy.txt')).size).toBe(payload.length)
    const file = await ro.open('/node_modules/pkg/lazy.txt', { read: true, write: false, append: false, truncate: false })
    try {
      expect(new TextDecoder().decode(await file.read(0, 64))).toBe('lazy-body')
    } finally { await file.close?.() }
    await expect(ro.open('/config/vfs-manifest.json', { read: true, write: true, append: false, truncate: false }))
      .rejects.toMatchObject({ code: 'EROFS' })
  })

  it('serializes concurrent exclusive creation of a new file', async () => {
    const device = new FakeOpfs()
    device.install()
    const store = await OpfsVfs.open()
    try {
      const path = '/workspaces/item'
      const a = store.promises.writeFile(path, 'a', { flag: 'wx' })
      const b = store.promises.writeFile(path, 'b', { flag: 'wx' })
      expect(await Promise.allSettled([a, b])).toEqual([
        { status: 'fulfilled', value: undefined },
        { status: 'rejected', reason: expect.objectContaining({ code: 'EEXIST' }) },
      ])
      await expect(store.promises.readFile(path, 'utf8')).resolves.toBe('a')
      expect(device.blobs.files.size).toBe(1)
    } finally { await store.close() }
  })
})

describe('shared symlinks', () => {
  it('follows relative and absolute targets and resolves dot-dot after a link', async () => {
    const device = new FakeOpfs()
    device.install()
    const store = await OpfsVfs.open()
    try {
      store.mkdirSync('/workspaces/a/b', { recursive: true })
      await store.promises.writeFile('/workspaces/a/item', 'parent')
      await store.promises.writeFile('/workspaces/a/b/item', 'nested')
      store.symlinkSync('a/b', '/workspaces/nested')
      store.symlinkSync('/workspaces/a/item', '/workspaces/absolute')
      expect(store.readlinkSync('/workspaces/nested')).toBe('a/b')
      expect(store.realpathSync('/workspaces/nested/../item')).toBe('/workspaces/a/item')
      await expect(store.promises.readFile('/workspaces/nested/item', 'utf8')).resolves.toBe('nested')
      await expect(store.promises.readFile('/workspaces/absolute', 'utf8')).resolves.toBe('parent')
      expect(store.statSync('/workspaces/nested/').isDirectory()).toBe(true)
      expect(store.lstatSync('/workspaces/nested').isSymbolicLink()).toBe(true)
      expect(store.lstatSync('/workspaces/absolute').mode).toBe(0o120777)
      expect(device.blobs.files.size).toBe(2)
    } finally { await store.close() }
  })

  it('lists broken links, rejects loops and keeps targets intact through rename and unlink', async () => {
    const device = new FakeOpfs()
    device.install()
    const store = await OpfsVfs.open()
    try {
      store.symlinkSync('loop-b', '/workspaces/loop-a')
      store.symlinkSync('loop-a', '/workspaces/loop-b')
      store.symlinkSync('missing', '/workspaces/broken')
      expect(store.existsSync('/workspaces/broken')).toBe(false)
      expect(() => store.statSync('/workspaces/broken')).toThrow(expect.objectContaining({ code: 'ENOENT' }))
      expect(() => store.realpathSync('/workspaces/loop-a')).toThrow(expect.objectContaining({ code: 'ELOOP' }))
      await expect(store.promises.readFile('/workspaces/broken')).rejects.toMatchObject({ code: 'ENOENT' })
      expect((store.readdirSync('/workspaces', { withFileTypes: true }) as import('../../vendor/deepseek-harness/packages/experimental/webworker-runtime/src/storage/types.ts').VfsDirent[])
        .find(entry => entry.name === 'broken')?.isSymbolicLink()).toBe(true)
      expect(() => store.linkSync('/workspaces/broken', '/workspaces/hard')).toThrow(expect.objectContaining({ code: 'EPERM' }))
      await expect(store.promises.writeFile('/workspaces/broken', 'x', { flag: 'wx' })).rejects.toMatchObject({ code: 'EEXIST' })
      await store.promises.writeFile('/workspaces/broken', 'target')
      store.renameSync('/workspaces/broken', '/workspaces/moved')
      expect(store.readlinkSync('/workspaces/moved')).toBe('missing')
      store.unlinkSync('/workspaces/moved')
      await expect(store.promises.readFile('/workspaces/missing', 'utf8')).resolves.toBe('target')
    } finally { await store.close() }
  })

  it('restores symlinks and resolves runtime-image targets through the composite', async () => {
    const device = new FakeOpfs()
    device.install()
    const store = await OpfsVfs.open()
    store.symlinkSync(DSH_ROOT + '/config/example', '/workspaces/image-link')
    store.symlinkSync('/usr/bin/python3', '/workspaces/guest-link')
    await store.close()

    const restarted = await OpfsVfs.open()
    try {
      const image = new MemoryVfs()
      image.seed(DSH_ROOT + '/config/example', 'bundled')
      const vfs = createCompositeVfs(image, restarted)
      expect(vfs.readlinkSync!('/workspaces/image-link')).toBe(DSH_ROOT + '/config/example')
      expect(vfs.readFileSync('/workspaces/image-link', 'utf8')).toBe('bundled')
      expect(vfs.realpathSync('/workspaces/image-link')).toBe(DSH_ROOT + '/config/example')
      expect(vfs.lstatSync!('/workspaces/guest-link').isSymbolicLink()).toBe(true)
      expect(vfs.existsSync('/workspaces/guest-link')).toBe(false)
      await expect(vfs.promises.readFile('/workspaces/guest-link')).rejects.toMatchObject({ code: 'ENOENT' })
      expect(device.blobs.files.size).toBe(0)
    } finally { await restarted.close() }
  })
})
