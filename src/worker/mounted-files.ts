import { Buffer } from 'buffer'
import { Readable } from '#dsh-runtime/node/builtin_modules/implemented/stream.ts'
import * as fs from '#dsh-runtime/node/builtin_modules/implemented/fs.ts'
import type { VfsBigIntStats, VfsStatOptions } from '#dsh-runtime/storage/types.ts'
import type { SharedFileIO } from './vm/guest-paths.ts'
import { isMountPath, localMounts } from './mounts.ts'
import { fail, fileStats, vfsPath } from './opfs-vfs.ts'

function mountedPath(path: string): string | undefined {
  if (typeof path !== 'string' || !isMountPath(path)) return
  const normalized = vfsPath(path)
  if (!isMountPath(normalized)) fail('EACCES', path)
  return normalized.slice(4) || '/'
}

async function mountedStat(path: string, opts?: VfsStatOptions) {
  const a = await localMounts.getattr(path)
  return fileStats({ ino: localMounts.identity(path), mode: a.mode!, time: (a.mtimeMs ?? 0) * 1000 },
    opts?.bigint, 3n, a.type === 'dir', a.size ?? 0)
}

type Path = Parameters<typeof fs.promises.stat>[0]
const local = (path: Path) => typeof path === 'string' ? mountedPath(path) : undefined

// Only the asynchronous calls used by the Harness file tools reach user folders.
// The synchronous image exposes only the mount directories used by sandbox policy.
export const mountOperations = {
  async stat(path: Path, options?: VfsStatOptions) {
    const p = local(path)
    return p ? mountedStat(p, options) : fs.promises.stat(path, options)
  },
  async lstat(path: Path, options?: VfsStatOptions) {
    const p = local(path)
    return p ? mountedStat(p, options) : fs.promises.lstat(path, options)
  },
  async realpath(path: Path) {
    const p = local(path)
    if (!p) return fs.promises.realpath(path)
    await localMounts.getattr(p)
    return p === '/' ? '/mnt' : '/mnt' + p
  },
  async readdir(...args: Parameters<typeof fs.promises.readdir>) {
    const p = local(args[0])
    if (!p) return fs.promises.readdir(...args)
    const entries = await localMounts.readdir(p)
    return typeof args[1] === 'object' && args[1]?.withFileTypes
      ? entries.map(e => ({ name: e.name, isFile: () => e.type === 'file', isDirectory: () => e.type === 'dir', isSymbolicLink: () => false }))
      : entries.map(e => e.name)
  },
  async readFile(...args: Parameters<typeof fs.promises.readFile>) {
    const p = local(args[0])
    if (!p) return fs.promises.readFile(...args)
    const data = Buffer.from(await (await localMounts.snapshot(p)).arrayBuffer())
    const encoding = typeof args[1] === 'string' ? args[1] : args[1]?.encoding
    return encoding ? data.toString(encoding) : data
  },
  async open(...args: Parameters<typeof fs.promises.open>) {
    const p = local(args[0])
    if (!p) return fs.promises.open(...args)
    if (args[1] && args[1] !== 'r') fail('ENOTSUP', '/mnt' + p)
    const file = await localMounts.open(p, { read: true, write: false, append: false, truncate: false })
    let offset = 0
    return {
      stat: (opts?: VfsStatOptions) => mountedStat(p, opts),
      async read(buffer: Uint8Array, start = 0, length = buffer.length - start, position: number | null = null) {
        const bytes = await file.read(position ?? offset, length)
        buffer.set(bytes, start)
        if (position === null) offset += bytes.length
        return { bytesRead: bytes.length, buffer }
      },
      async close() { await file.close?.() },
    }
  },
  async rm(...args: Parameters<typeof fs.promises.rm>) {
    const p = local(args[0])
    if (!p) return fs.promises.rm(...args)
    if (args[1]?.recursive) fail('ENOTSUP', '/mnt' + p)
    try { await localMounts.remove(p, false) }
    catch (e) { if (!args[1]?.force || (e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
  },
  publishFile(path: string, data: string | Uint8Array, exclusive: boolean, observed?: VfsBigIntStats, signal?: AbortSignal) {
    const p = mountedPath(path)
    if (p) return localMounts.publish(p, typeof data === 'string' ? new TextEncoder().encode(data) : data, exclusive, observed, signal)
  },
}

export function createReadStream(...args: Parameters<typeof fs.createReadStream>) {
  const p = local(args[0])
  if (!p) return fs.createReadStream(...args)
  const opts = typeof args[1] === 'string' ? { encoding: args[1] } : args[1]
  const start = opts?.start ?? 0
  const limit = (opts?.end ?? Infinity) + 1
  async function* chunks() {
    const file = await localMounts.open(p!, { read: true, write: false, truncate: false, append: false })
    for (let pos = start; pos < limit;) {
      opts?.signal?.throwIfAborted()
      const bytes = await file.read(pos, Math.min(65536, limit - pos))
      if (!bytes.length) break
      yield Buffer.from(bytes)
      pos += bytes.length
    }
  }
  return Readable.from(chunks(), { objectMode: false, encoding: opts?.encoding ?? undefined, signal: opts?.signal })
}

// Host commands share the VM's mount table but cannot use Node's active VFS.
export function commandFiles(disk: SharedFileIO): SharedFileIO {
  return {
    stat(path, options) {
      const p = mountedPath(path)
      return p ? mountedStat(p, options) : disk.stat(path, options)
    },
    async readFile(path, options) {
      const p = mountedPath(path)
      if (!p) return disk.readFile(path, options)
      const file = await localMounts.snapshot(p)
      return (typeof options === 'string' || options?.encoding) ? file.text() : new Uint8Array(await file.arrayBuffer())
    },
    async mkdir(path, options) {
      const p = mountedPath(path)
      if (!p) return disk.mkdir(path, options)
      if (options?.recursive) await localMounts.mkdirp(p)
      else await localMounts.mkdir(p)
      return undefined
    },
    writeFile(path, data, options) {
      return mountOperations.publishFile(path, data, options?.flag === 'wx') ?? disk.writeFile(path, data, options)
    },
    rename: (from, to) => disk.rename(from, to),
    rm: (path, options) => disk.rm(path, options),
  }
}
