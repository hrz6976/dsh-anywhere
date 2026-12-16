import type { MemoryVfs } from '#dsh-runtime/storage/memory.ts'
import type { Vfs } from '#dsh-runtime/storage/types.ts'
import {
  DSH_ROOT, HOST_TMP, USER_HOME, WORKSPACES, fail, followOpenPath, isWritableFlags, volume, vfsPath, type OpfsVfs,
} from './opfs-vfs.ts'

export function createCompositeVfs(image: MemoryVfs, disk: OpfsVfs): Vfs {
  for (const unused of ['tmp', 'workspace']) {
    image.rmSync(DSH_ROOT + '/' + unused, { recursive: true, force: true })
  }
  image.seedDirectory(USER_HOME)
  image.seedDirectory(WORKSPACES)
  image.seedDirectory(HOST_TMP)
  // Harness validates writable roots with realpathSync.native and statSync.
  image.seedDirectory('/mnt')

  function locate(path: string, follow = true, recursive = false): { store: Vfs; path: string; volume?: string } {
    if (!volume(path) && !volume(vfsPath(path))) return { store: image, path }
    const resolved = disk.resolvePath(path, follow, recursive)
    const mounted = volume(resolved.path)
    if (mounted) return { store: disk, path, volume: mounted }
    if (resolved.linked && resolved.path !== DSH_ROOT && !resolved.path.startsWith(DSH_ROOT + '/')) fail('ENOENT', resolved.path)
    return { store: image, path: resolved.path }
  }

  const at = <T>(path: string, operation: (store: Vfs, path: string) => T, follow = true, recursive = false): T => {
    const found = locate(path, follow, recursive)
    return operation(found.store, found.path)
  }
  const writable = <T>(path: string, operation: (store: Vfs, path: string) => T, follow = true, recursive = false): T => {
    const found = locate(path, follow, recursive)
    if (found.store === image) fail('EROFS', found.path)
    return operation(found.store, found.path)
  }
  const pair = <T>(from: string, to: string, operation: (store: Vfs, from: string, to: string) => T): T => {
    const a = locate(from, false)
    const b = locate(to, false)
    if (a.volume !== b.volume) fail('EXDEV', to)
    if (a.store === image) fail('EROFS', to)
    return operation(a.store, a.path, b.path)
  }
  const vfs: Vfs = {
    readFileSync: (p, o) => at(p, (fs, path) => fs.readFileSync(path, o)),
    writeFileSync: (p, d, o) => writable(p, (fs, path) => fs.writeFileSync(path, d, o), followOpenPath(o?.flag ?? 'w')),
    appendFileSync: (p, d) => writable(p, (fs, path) => fs.appendFileSync(path, d)),
    existsSync(p) {
      try { return at(p, (fs, path) => fs.existsSync(path)) }
      catch { return false }
    },
    statSync: (p, o) => {
      try { return at(p, (fs, path) => fs.statSync(path, o)) }
      catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if ((o as { throwIfNoEntry?: boolean } | undefined)?.throwIfNoEntry === false && (code === 'ENOENT' || code === 'ENOTDIR')) {
          return undefined as never
        }
        throw error
      }
    },
    lstatSync: (p, o) => {
      try { return at(p, (fs, path) => fs.lstatSync?.(path, o) ?? fs.statSync(path, o), false) }
      catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if ((o as { throwIfNoEntry?: boolean } | undefined)?.throwIfNoEntry === false && (code === 'ENOENT' || code === 'ENOTDIR')) {
          return undefined as never
        }
        throw error
      }
    },
    readlinkSync: p => at(p, (fs, path) => fs.readlinkSync?.(path) ?? fail('EOPNOTSUPP', path), false),
    symlinkSync: (target, p) => writable(p, (fs, path) => {
      if (!fs.symlinkSync) fail('EOPNOTSUPP', path)
      fs.symlinkSync(target, path)
    }, false),
    readdirSync: (p, o) => at(p, (fs, path) => fs.readdirSync(path, o)),
    realpathSync: p => at(p, (fs, path) => fs.realpathSync(path)),
    mkdirSync: (p, o) => at(p, (fs, path) => {
      if (fs === image) {
        if (o?.recursive && fs.existsSync(path) && fs.statSync(path).isDirectory()) return undefined
        fail('EROFS', path)
      }
      return fs.mkdirSync(path, o)
    }, !!o?.recursive, o?.recursive),
    renameSync: (a, b) => pair(a, b, (fs, from, to) => fs.renameSync(from, to)),
    linkSync: (a, b) => pair(a, b, (fs, from, to) => fs.linkSync(from, to)),
    truncateSync: (p, n) => writable(p, (fs, path) => fs.truncateSync(path, n)),
    chmodSync: (p, m) => writable(p, (fs, path) => fs.chmodSync(path, m)),
    unlinkSync: p => writable(p, (fs, path) => fs.unlinkSync(path), false),
    rmSync(p, o) {
      try { writable(p, (fs, path) => fs.rmSync(path, o), false) }
      catch (error) { if (!o?.force || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    },
    mkdtempSync: p => writable(p, (fs, path) => fs.mkdtempSync(path)),
    openFileSync: (p, f = 'r', m) => at(p, (fs, path) => {
      if (fs === image && isWritableFlags(f)) fail('EROFS', path)
      return fs.openFileSync(path, f, m)
    }, followOpenPath(f)),
    seed: (p, d, o) => at(p, (fs, path) => fs.seed(path, d, o), true, true),
    seedDirectory: (p, o) => at(p, (fs, path) => fs.seedDirectory(path, o), true, true),
    whenReadable: p => at(p, (fs, path) => fs.whenReadable(path)),
    async prepare(p, flags, operation) {
      const { store, path } = locate(p, followOpenPath(flags))
      if (store === disk) return await disk.prepare(path, flags, operation)
      if (isWritableFlags(flags)) fail('EROFS', path)
      await image.whenReadable(path)
      return operation()
    },
    subscribe(listener) {
      const disposeImage = image.subscribe(listener)
      const disposeDisk = disk.subscribe(listener)
      return () => { disposeImage(); disposeDisk() }
    },
    async flush() { await Promise.all([image.flush(), disk.flush()]) },
    usage() {
      const a = image.usage()
      const b = disk.usage()
      return { bytes: a.bytes + b.bytes, directories: a.directories + b.directories - 4, files: a.files + b.files }
    },
    promises: {
      readFile: async (p, o) => at(p, (fs, path) => fs.promises.readFile(path, o)),
      writeFile: async (p, d, o) => writable(p, (fs, path) => fs.promises.writeFile(path, d, o), followOpenPath(o?.flag ?? 'w')),
      appendFile: async (p, d) => writable(p, (fs, path) => fs.promises.appendFile(path, d)),
      mkdir: async (p, o) => vfs.mkdirSync(p, o),
      readdir: async (p, o) => vfs.readdirSync(p, o),
      stat: async (p, o) => vfs.statSync(p, o),
      lstat: async (p, o) => vfs.lstatSync!(p, o),
      readlink: async p => vfs.readlinkSync!(p),
      symlink: async (target, path) => { vfs.symlinkSync!(target, path) },
      realpath: async p => vfs.realpathSync(p),
      access: async p => { vfs.realpathSync(p) },
      rename: async (a, b) => vfs.renameSync(a, b),
      link: async (a, b) => vfs.linkSync(a, b),
      unlink: async p => vfs.unlinkSync(p),
      rm: async (p, o) => vfs.rmSync(p, o),
      mkdtemp: async p => vfs.mkdtempSync(p),
      truncate: async (p, n) => writable(p, (fs, path) => fs.promises.truncate(path, n)),
      chmod: async (p, m) => vfs.chmodSync(p, m),
      opendir: async p => at(p, (fs, path) => fs.promises.opendir(path)),
      open: async (p, f = 'r', m) => at(p, (fs, path) => {
        if (fs === image && isWritableFlags(f)) fail('EROFS', path)
        return fs.promises.open(path, f, m)
      }, followOpenPath(f)),
    },
  }
  return vfs
}
