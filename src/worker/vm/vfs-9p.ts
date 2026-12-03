import type { Fs, FsAttr, FsFile, FsSetAttr } from 'unkernel/web'
import type { MemoryVfs } from '#dsh-runtime/storage/memory.ts'
import type { VfsBigIntStats, VfsDirent, VfsOpenFile } from '#dsh-runtime/storage/types.ts'
import { fail, type OpfsVfs } from '../opfs-vfs.ts'

function attr(stat: VfsBigIntStats): FsAttr {
  return {
    type: stat.isDirectory() ? 'dir' : stat.isSymbolicLink() ? 'symlink' : 'file', ino: stat.ino, mode: Number(stat.mode & 0o7777n),
    size: Number(stat.size), uid: 0, gid: 0, nlink: Number(stat.nlink),
    mtimeMs: Number(stat.mtimeNs) / 1_000_000, ctimeMs: Number(stat.ctimeNs) / 1_000_000,
    version: Number(stat.mtimeNs / 1000n % 0xffffffffn) + 1,
  }
}

export function mountVfs(store: OpfsVfs, root: string): Fs {
  const full = (path: string): string => path === '/' ? root : root + path
  const getattr = (path: string): FsAttr => attr(store.lstatSync(path, { bigint: true }) as VfsBigIntStats)
  const decorate = (file: VfsOpenFile): FsFile => ({
    read: (offset, length) => file.read(offset, length),
    ...(file.writable ? { write: (offset: number, data: Uint8Array) => store.fromGuest(() => file.write(offset, data)) } : {}),
    getattr: () => attr(file.statBigInt()),
    setattr: ({ size, mode }) => store.fromGuest(() => {
      if (size !== undefined) file.truncate(size)
      if (mode !== undefined) file.chmod(mode)
    }),
    fsync: () => store.flush(),
    close: () => file.close?.(),
  })
  return {
    getattr: path => getattr(full(path)),
    readdir(path) {
      const parent = full(path)
      return store.readdirSync(parent, { withFileTypes: true }).map((entry: import('#dsh-runtime/storage/types.ts').VfsDirent) => ({
        name: entry.name, type: entry.isDirectory() ? 'dir' : entry.isSymbolicLink() ? 'symlink' : 'file',
        ino: store.lstatSync(parent + '/' + entry.name).ino,
      }))
    },
    async open(path, { append, read, write, truncate }) {
      const real = full(path)
      const flag = (read && write ? 2 : write ? 1 : 0) | (append ? 1024 : 0)
      return await store.prepare(real, flag, () => store.fromGuest(() => {
        const file = store.openFileSync(real, flag)
        try {
          if (truncate) file.truncate(0)
          return decorate(file)
        } catch (error) {
          file.close?.()
          throw error
        }
      }))
    },
    async create(path, mode) {
      const real = full(path)
      return await store.prepare(real, 'wx+', () => store.fromGuest(() => decorate(store.openFileSync(real, 'wx+', mode))))
    },
    mkdir: (path, mode) => store.fromGuest(() => { store.mkdirSync(full(path), { mode }) }),
    remove(path, directory) {
      const real = full(path)
      store.fromGuest(() => {
        if (directory) {
          if (!store.lstatSync(real).isDirectory()) fail('ENOTDIR', real)
          store.rmSync(real)
        } else store.unlinkSync(real)
      })
    },
    rename: (from, to) => store.fromGuest(() => store.renameSync(full(from), full(to))),
    link: (from, to) => store.fromGuest(() => store.linkSync(full(from), full(to))),
    symlink: (path, target) => store.fromGuest(() => store.symlinkSync(target, full(path))),
    readlink: path => store.readlinkSync(full(path)),
    async setattr(path: string, { size, mode }: FsSetAttr) {
      const real = full(path)
      if (store.lstatSync(real).isSymbolicLink()) {
        if (size !== undefined) fail('EINVAL', real)
        return
      }
      if (size !== undefined) {
        await store.prepare(real, 'r+', () => store.fromGuest(() => store.truncateSync(real, size)))
      }
      if (mode !== undefined) store.fromGuest(() => store.chmodSync(real, mode))
    },
    async statfs() {
      const { quota = 0, usage = 0 } = await navigator.storage.estimate()
      const bsize = 4096
      return { bsize, blocks: Math.floor(quota / bsize), bfree: Math.floor(Math.max(0, quota - usage) / bsize) }
    },
  }
}

export function mountReadOnlyVfs(store: MemoryVfs, root: string): Fs {
  const full = (path: string): string => path === '/' ? root : root + path
  return {
    getattr: path => attr(store.statSync(full(path), { bigint: true }) as VfsBigIntStats),
    readdir(path) {
      const parent = full(path)
      return store.readdirSync(parent, { withFileTypes: true }).map((entry: VfsDirent) => ({
        name: entry.name,
        type: entry.isDirectory() ? 'dir' : entry.isSymbolicLink() ? 'symlink' : 'file',
        ino: store.statSync(parent + '/' + entry.name).ino,
      }))
    },
    async open(path, { write, append, truncate }) {
      const real = full(path)
      if (write || append || truncate) fail('EROFS', real)
      await store.whenReadable(real)
      const file = store.openFileSync(real, 'r')
      return {
        read: (offset, length) => file.read(offset, length),
        getattr: () => attr(file.statBigInt()),
        close: () => file.close?.(),
      }
    },
    statfs() {
      const bsize = 4096
      return { bsize, blocks: Math.max(1, Math.ceil(store.usage().bytes / bsize)), bfree: 0 }
    },
  }
}
