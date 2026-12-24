import type { Fs, FsAttr, FsDirEntry, FsFile, FsOpenFlags, FsSetAttr } from 'unkernel/web'
import type { MemoryVfs } from '#dsh-runtime/storage/memory.ts'

export interface LocalMount {
  id: string
  alias: string
  handle: FileSystemDirectoryHandle
}

function fail(code: string, path: string): never {
  throw Object.assign(new Error(code + ': /mnt' + path), { code, path: '/mnt' + path })
}

const codes: Record<string, string> = {
  NotFoundError: 'ENOENT', NotAllowedError: 'EACCES', SecurityError: 'EACCES',
  TypeMismatchError: 'ENOTDIR', InvalidModificationError: 'ENOTEMPTY',
  NoModificationAllowedError: 'EBUSY', QuotaExceededError: 'ENOSPC', InvalidStateError: 'ESTALE',
}

export function isMountPath(path: string) {
  return path === '/mnt' || path.startsWith('/mnt/')
}

async function directory(root: FileSystemDirectoryHandle, parts: string[], beforeCreate?: () => void) {
  for (const part of parts) {
    beforeCreate?.()
    root = await root.getDirectoryHandle(part, { create: !!beforeCreate })
  }
  return root
}

async function lookup(parent: FileSystemDirectoryHandle, name: string) {
  try { return await parent.getFileHandle(name) }
  catch (error) {
    if ((error as Error).name === 'TypeMismatchError') return parent.getDirectoryHandle(name)
    if ((error as Error).name === 'NotFoundError') return undefined
    throw error
  }
}

function attr(file?: File): FsAttr {
  return file
    ? { type: 'file', mode: 0o644, size: file.size, mtimeMs: file.lastModified, version: 0 }
    : { type: 'dir', mode: 0o755 }
}

// A single permanent 9p export. All paths here are relative to the export root,
// including the leading slash. Only the page may add or remove its direct children.
export class LocalMounts implements Fs {
  private mounts = new Map<string, LocalMount>()
  private mutations = new Map<LocalMount, Promise<unknown>>()
  private image?: MemoryVfs
  revision = 0
  onDenied?: (mount: LocalMount) => void

  // Harness checks workspace roots with realpathSync and statSync. Mirror only empty directories.
  mirrorRoots(image: MemoryVfs) {
    this.image = image
    for (const path of this.list()) image.seedDirectory(path)
  }

  set(records: LocalMount[]) {
    const next = new Map<string, LocalMount>()
    for (const m of records) {
      if (!/^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(m.alias) || next.has(m.alias)) fail('EINVAL', '/' + m.alias)
      const current = this.mounts.get(m.alias)
      next.set(m.alias, current?.id === m.id ? current : m)
    }
    for (const alias of this.mounts.keys()) {
      if (!next.has(alias)) this.image?.rmSync('/mnt/' + alias, { recursive: true })
    }
    for (const alias of next.keys()) this.image?.seedDirectory('/mnt/' + alias)
    this.mounts = next
    this.revision++
  }

  list() {
    return [...this.mounts.keys()].map(alias => '/mnt/' + alias)
  }

  // File versions must not survive alias reuse, even if size and time coincide.
  identity(path: string) {
    const key = (this.mounts.get(path.split('/')[1])?.id ?? '') + path
    let hash = 2166136261
    for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619)
    return hash >>> 0
  }

  private check(mount: LocalMount) {
    if (this.mounts.get(mount.alias) !== mount) fail('ESTALE', '/' + mount.alias)
  }

  private async access<T>(path: string, write: boolean,
    task: (mount: LocalMount, parts: string[]) => Promise<T>, opened?: LocalMount): Promise<T> {
    if (opened) this.check(opened)
    if (path === '/') fail(write ? 'EROFS' : 'EISDIR', path)
    const [prefix, alias, ...parts] = path.split('/')
    if (prefix || !alias || parts.some(p => !p || p === '.' || p === '..' || /[\\\0]/.test(p))) fail('EINVAL', path)
    if (write && !parts.length) fail('EROFS', path)
    const mount = this.mounts.get(alias)
    if (!mount) fail('ENOENT', path)
    const run = async () => {
      this.check(mount)
      try {
        const result = await task(mount, parts)
        this.check(mount)
        if (write) this.revision++
        return result
      } catch (error) {
        if (!(error instanceof DOMException)) throw error
        if (error.name === 'NotAllowedError' && this.mounts.get(alias) === mount) this.onDenied?.(mount)
        fail(codes[error.name] ?? 'EIO', path)
      }
    }
    if (!write) return run()
    // Serialize check/create and read-modify-commit across Bash, tools and Office.
    const old = this.mutations.get(mount)
    const op = old ? old.then(run, run) : run()
    this.mutations.set(mount, op)
    try { return await op }
    finally { if (this.mutations.get(mount) === op) this.mutations.delete(mount) }
  }

  async getattr(path: string): Promise<FsAttr> {
    if (path === '/') return { type: 'dir', mode: 0o555 }
    return this.access(path, false, async (mount, parts) => {
      if (!parts.length) return attr()
      const name = parts.pop()!
      const entry = await lookup(await directory(mount.handle, parts), name)
      if (!entry) fail('ENOENT', path)
      return attr(entry.kind === 'file' ? await entry.getFile() : undefined)
    })
  }

  async readdir(path: string): Promise<FsDirEntry[]> {
    if (path === '/') return [...this.mounts.keys()].map(name => ({ name, type: 'dir' }))
    return this.access(path, false, async (mount, parts) => {
      const dir = await directory(mount.handle, parts)
      const entries: FsDirEntry[] = []
      for await (const item of (dir as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> }).values()) {
        entries.push({ name: item.name, type: item.kind === 'directory' ? 'dir' : 'file' })
      }
      return entries
    })
  }

  async mkdirp(path: string) {
    if (path.split('/').length === 2) {
      await this.getattr(path)
      return
    }
    await this.access(path, true, (mount, parts) => directory(mount.handle, parts, () => this.check(mount)))
  }

  async mkdir(path: string, _mode?: number) {
    await this.access(path, true, async (mount, parts) => {
      const name = parts.pop()!
      const parent = await directory(mount.handle, parts)
      if (await lookup(parent, name)) fail('EEXIST', path)
      this.check(mount)
      await parent.getDirectoryHandle(name, { create: true })
    })
  }

  async remove(path: string, dir: boolean) {
    await this.access(path, true, async (mount, parts) => {
      const name = parts.pop()!
      const parent = await directory(mount.handle, parts)
      const item = await lookup(parent, name)
      if (!item) fail('ENOENT', path)
      if (dir !== (item.kind === 'directory')) fail(dir ? 'ENOTDIR' : 'EISDIR', path)
      this.check(mount)
      await parent.removeEntry(name)
    })
  }

  async snapshot(path: string, opened?: LocalMount) {
    return this.access(path, false, async (mount, parts) => {
      if (!parts.length) fail('EISDIR', path)
      const name = parts.pop()!
      const entry = await lookup(await directory(mount.handle, parts), name)
      if (!entry) fail('ENOENT', path)
      if (entry.kind !== 'file') fail('EISDIR', path)
      return entry.getFile()
    }, opened)
  }

  // A failed Tclunk (close) can still yield shell exit 0. Acknowledge Twrite
  // only after the browser has published the stream, including its final checks.
  private async commit(mount: LocalMount, handle: FileSystemFileHandle, keepExistingData: boolean,
    write: (stream: FileSystemWritableFileStream) => Promise<void>, signal?: AbortSignal) {
    this.check(mount)
    const options = { keepExistingData, mode: 'exclusive' }
    const stream = await handle.createWritable(options)
    try {
      await write(stream)
      signal?.throwIfAborted()
      this.check(mount)
      await stream.close()
    } catch (error) {
      await stream.abort().catch(() => {})
      throw error
    }
  }

  // A whole-file Host write uses one browser swap, without a POSIX staging
  // directory, synthetic hard links, or copy-and-delete replacement.
  async publish(path: string, data: Uint8Array, exclusive: boolean, observed?: {
    ino: bigint; size: bigint; mtimeMs: bigint
  }, signal?: AbortSignal) {
    await this.access(path, true, async (mount, parts) => {
      signal?.throwIfAborted()
      const name = parts.pop()!
      const parent = await directory(mount.handle, parts, observed ? undefined : () => this.check(mount))
      const entry = await lookup(parent, name)
      if (entry && exclusive) fail('EEXIST', path)
      if (entry?.kind === 'directory') fail('EISDIR', path)
      if (observed && (!entry || BigInt(this.identity(path)) !== observed.ino)) fail('ESTALE', path)
      this.check(mount)
      signal?.throwIfAborted()
      const handle = entry ?? await parent.getFileHandle(name, { create: true })
      await this.commit(mount, handle, false, async stream => {
        await stream.write(data as Uint8Array<ArrayBuffer>)
        if (observed || exclusive) {
          const current = await handle.getFile()
          if (observed && (BigInt(current.size) !== observed.size || BigInt(current.lastModified) !== observed.mtimeMs)) fail('ESTALE', path)
          if (exclusive && current.size !== 0) fail('EEXIST', path)
        }
      }, signal)
    })
  }

  private descriptor(path: string, mount: LocalMount, handle: FileSystemFileHandle, writable: boolean, append: boolean): FsFile {
    return {
      getattr: () => this.access(path, false, async () => attr(await handle.getFile()), mount),
      read: (offset, length) => this.access(path, false, async () =>
        new Uint8Array(await (await handle.getFile()).slice(offset, offset + length).arrayBuffer()), mount),
      ...(writable && {
        write: (offset: number, bytes: Uint8Array) => this.access(path, true, async () => {
          const position = append ? (await handle.getFile()).size : offset
          await this.commit(mount, handle, true, stream => stream.write({ type: 'write', position, data: bytes.slice() }))
          return bytes.length
        }, mount),
        setattr: (attrs: FsSetAttr) => this.setattr(path, attrs, mount),
      }),
    }
  }

  async open(path: string, flags: FsOpenFlags): Promise<FsFile> {
    return this.access(path, flags.write || flags.truncate, async (mount, parts) => {
      if (!parts.length) fail('EISDIR', path)
      const name = parts.pop()!
      const handle = await (await directory(mount.handle, parts)).getFileHandle(name)
      if (flags.truncate) await this.commit(mount, handle, false, async () => {})
      return this.descriptor(path, mount, handle, flags.write, flags.append)
    })
  }

  async create(path: string): Promise<FsFile> {
    return this.access(path, true, async (mount, parts) => {
      const name = parts.pop()!
      const parent = await directory(mount.handle, parts)
      if (await lookup(parent, name)) fail('EEXIST', path)
      this.check(mount)
      const handle = await parent.getFileHandle(name, { create: true })
      return this.descriptor(path, mount, handle, true, false)
    })
  }

  async setattr(path: string, attrs: FsSetAttr, opened?: LocalMount) {
    const size = attrs.size
    if (size === undefined) fail('EOPNOTSUPP', path)
    await this.access(path, true, async (mount, parts) => {
      const name = parts.pop()!
      const handle = await (await directory(mount.handle, parts)).getFileHandle(name)
      await this.commit(mount, handle, size !== 0, stream => stream.truncate(size))
    }, opened)
  }
}

export const localMounts = new LocalMounts()
