import type { VfsBigIntStats } from '#dsh-runtime/storage/types.ts'
import {
  isHostFileSystemRequest, respondToHostFileSystem, type HostFileSystemRequest,
} from '../../../../node_modules/@wasmer/sdk/dist/host-filesystem.js'
import { fail, vfsPath, type OpfsVfs } from '../../opfs-vfs.ts'

type Root = { path: string; writable: boolean }
type OpenFile = ReturnType<OpfsVfs['openFileSync']>
const CHUNK_BYTES = 64 * 1024 // Maximum read/write request in the SDK's native filesystem protocol.

// The SDK sends paths relative to each mount. Both workers assign IDs starting at 1.
export function edgeMounts(roots: readonly Root[]): string[] {
  return [...new Set(roots.map(({ path }) => {
    if (path === '/' || vfsPath(path) !== path) fail('EINVAL', path)
    return '/' + path.split('/')[1]
  }))]
}

function metadata(stat: VfsBigIntStats) {
  return {
    kind: stat.isDirectory() ? 'directory' : 'file', size: Number(stat.size),
    accessed: String(stat.atimeNs), modified: String(stat.mtimeNs), created: String(stat.birthtimeNs),
  }
}

function microseconds(ns: unknown): number | undefined {
  if (ns === null) return undefined
  if (typeof ns !== 'string' || !/^\d{1,20}$/.test(ns)) fail('EINVAL', 'timestamp')
  const value = Number(BigInt(ns) / 1000n)
  if (!Number.isSafeInteger(value)) fail('EINVAL', 'timestamp')
  return value
}

function offset(n: unknown): number {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) fail('EINVAL', 'offset')
  return n
}

export class EdgeStorage {
  private readonly roots: Root[]
  private readonly mounts: string[]
  private readonly files = new Map<number, { mount: number; file: OpenFile }>()
  private next = 1
  private closed = false

  constructor(private readonly disk: OpfsVfs, roots: readonly Root[]) {
    this.mounts = edgeMounts(roots)
    this.roots = roots.map(root => ({ ...root })).sort((a, b) => b.path.length - a.path.length)
  }

  close(): void {
    this.closed = true
    for (const { file } of this.files.values()) file.close?.()
    this.files.clear()
  }

  async respond(message: unknown): Promise<void> {
    if (!isHostFileSystemRequest(message) || !(message.response instanceof SharedArrayBuffer)) return
    try {
      respondToHostFileSystem(message, { value: await this.dispatch(message) })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      respondToHostFileSystem(message, { error: {
        code: typeof code === 'string' ? code : 'EIO', message: (error as Error).message,
      } })
    }
  }

  private root(path: string): Root | undefined {
    return this.roots.find(root => path === root.path || path.startsWith(root.path + '/'))
  }

  // Keep parents such as /root/.dsh visible without listing any other profiles.
  private children(path: string): string[] | undefined {
    if (this.root(path)) return undefined
    const names = this.roots.filter(root => root.path.startsWith(path + '/'))
      .map(root => root.path.slice(path.length + 1).split('/')[0])
    return names.length ? [...new Set(names)].sort() : undefined
  }

  private resolve(name: string, follow = true) {
    const source = this.root(name)
    if (!source) fail('EACCES', name)
    const { path } = this.disk.resolvePath(name, follow)
    const target = this.root(path)
    if (!target) fail('EACCES', name)
    return { path, writable: source.writable && target.writable }
  }

  private mutable(name: string, operation: 'mkdir' | 'remove' | 'rename' | 'setTimes'): string {
    if (operation === 'mkdir' && this.children(name)) fail('EEXIST', name)
    const { path, writable } = this.resolve(name, operation === 'setTimes')
    if (!writable) fail('EACCES', name)
    if (operation === 'remove' || operation === 'rename') {
      const protectedPath = (p: string) => this.roots.some(root => p === root.path || root.path.startsWith(p + '/'))
      if (protectedPath(name) || protectedPath(path)) fail('EBUSY', name)
    }
    return path
  }

  private stat(name: string) {
    if (this.children(name)) return { kind: 'directory', size: 0 }
    return metadata(this.disk.statSync(this.resolve(name).path, { bigint: true }) as VfsBigIntStats)
  }

  private list(path: string) {
    const names = this.children(path) ?? this.disk.readdirSync(this.resolve(path).path)
    return names.flatMap(name => {
      try { return [{ name, ...this.stat(path + '/' + name) }] }
      catch (error) {
        // The SDK only understands files and directories. Hide unresolved links.
        if (['ENOENT', 'EACCES', 'ELOOP', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code!)) return []
        throw error
      }
    })
  }

  private open(mount: number, name: string, args: unknown[]) {
    const [, read, write, create, exclusive, truncate, append] = args
    const { path, writable } = this.resolve(name, !exclusive)
    // WASIX requests read+write even for fs.readFileSync. Never give those
    // descriptors write access on a read-only root, or allow creation/truncation.
    if (!writable && (!read || create || exclusive || truncate || append)) fail('EACCES', name)
    const flags = (write && writable ? (read ? 2 : 1) : 0) | (create ? 64 : 0)
      | (exclusive ? 192 : 0) | (truncate ? 512 : 0) | (append ? 1024 : 0)
    return this.disk.prepare(path, flags, () => {
      // A host rename, symlink swap or session teardown can race OPFS handle acquisition.
      if (this.closed) fail('EBADF', name)
      if (this.resolve(name, !exclusive).path !== path) fail('EACCES', name)
      const file = this.disk.openFileSync(path, flags)
      const id = this.next++
      this.files.set(id, { mount, file })
      return id
    })
  }

  private dispatch({ mount, method, args }: HostFileSystemRequest) {
    if (this.closed) fail('EBADF', method)
    const base = this.mounts[mount - 1]
    if (!Number.isInteger(mount) || !base) fail('EACCES', method)
    const path = (name: unknown) => {
      if (typeof name !== 'string' || name.startsWith('/') || name.split('/').includes('..')) fail('EACCES', method)
      return vfsPath(base + '/' + name)
    }
    if (method === 'sync') return this.disk.flush().then(() => null)
    const [key, b, c] = args
    switch (method) {
      case 'stat': return this.stat(path(key))
      case 'readDir': return this.list(path(key))
      case 'mkdir': this.disk.mkdirSync(this.mutable(path(key), method)); return null
      case 'remove': this.disk.rmSync(this.mutable(path(key), method)); return null
      case 'rename':
        this.disk.renameSync(this.mutable(path(key), method), this.mutable(path(b), method))
        return null
      case 'setTimes':
        this.disk.setTimesSync(this.mutable(path(key), method), { atime: microseconds(b), mtime: microseconds(c) })
        return null
      case 'open': return this.open(mount, path(key), args)
    }
    if (typeof key !== 'number') fail('ENOTSUP', method)
    const entry = this.files.get(key)
    if (!entry && method === 'close') return null // WASIX can close a handle again on drop.
    if (!entry || entry.mount !== mount) fail('EBADF', method)
    const { file } = entry
    switch (method) {
      case 'fileStat': return metadata(file.statBigInt())
      case 'read': {
        const length = offset(c)
        if (length > CHUNK_BYTES) fail('EINVAL', method)
        return file.read(offset(b), length)
      }
      case 'write':
        if (!(c instanceof Uint8Array) || c.length > CHUNK_BYTES) fail('EINVAL', method)
        return file.write(offset(b), c)
      case 'setLen': file.truncate(offset(b)); return null
      case 'setFileTimes': file.setTimes({ atime: microseconds(b), mtime: microseconds(c) }); return null
      case 'flush': return this.disk.flush().then(() => null)
      case 'close': file.close?.(); this.files.delete(key); return null
      default: fail('ENOTSUP', method)
    }
  }
}
