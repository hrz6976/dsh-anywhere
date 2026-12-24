import { basename, dirname, resolve } from '#dsh-runtime/module-system/posix-path.ts'
import type {
  Vfs, VfsBigIntStats, VfsDir, VfsDirent, VfsFileHandle, VfsMutation, VfsMutationListener,
  VfsOpenFile, VfsReadOptions, VfsSeedOptions, VfsStatOptions, VfsStats, VfsWriteOptions,
} from '#dsh-runtime/storage/types.ts'

export const WORKSPACES = '/workspaces'
export const USER_HOME = '/root'
export const DSH_HOME = USER_HOME + '/.dsh'
export const HOST_TMP = '/tmp'
export const DSH_ROOT = '/opt/dsh'

const STORE = 'dsh-fs-v1'
const SLOTS = ['meta-a.json', 'meta-b.json'] as const
const HANDLE_LIMIT = 128
const PRELOAD_LIMIT = 64 * 1024
const empty = new Uint8Array()
const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function vfsPath(path: string): string {
  if (path.includes('\0')) fail('EINVAL', path)
  return resolve(path).replace(/\/$/, '') || '/'
}

export function volume(path: string): string | undefined {
  if (path === WORKSPACES || path.startsWith(WORKSPACES + '/')) return WORKSPACES
  if (path === USER_HOME || path.startsWith(USER_HOME + '/')) return USER_HOME
  if (path === HOST_TMP || path.startsWith(HOST_TMP + '/')) return HOST_TMP
  return undefined
}

export function fail(code: string, path: string): never {
  throw Object.assign(new Error(`${code}: '${path}'`), { code, path })
}

function missing(error: unknown): boolean {
  return (error as Error)?.name === 'NotFoundError'
}

interface Metadata {
  ino: number
  mode: number
  time: number
  atime?: number
}

/** OPFS manifest timestamps use integer microseconds. */
interface FileTimes {
  atime?: number
  mtime?: number
}

interface Directory extends Metadata {
  children: Set<string>
}

interface FileNode extends Metadata {
  size: number
  paths: Set<string>
  refs: number
  ephemeral?: boolean
  handle?: FileSystemSyncAccessHandle
  opening?: Promise<void>
  buffered?: Uint8Array
  preloaded?: Uint8Array
  syncReaders: number
}

interface LinkNode extends Metadata {
  target: string
}

type Node = Directory | FileNode | LinkNode
export type SavedNode = Metadata & { paths: string[]; size?: number; target?: string }
interface Manifest {
  sequence: number
  nodes: SavedNode[]
}

function isDirectory(node: Node): node is Directory {
  return 'children' in node
}

function isLink(node: Node): node is LinkNode {
  return 'target' in node
}

function isFile(node: Node): node is FileNode {
  return 'paths' in node
}

export function followOpenPath(flags: string | number): boolean {
  return typeof flags === 'number' ? !(flags & 131072) && (flags & 192) !== 192 : !flags.includes('x')
}

function checksum(bytes: Uint8Array): number {
  let hash = 2166136261
  for (const value of bytes) hash = Math.imul(hash ^ value, 16777619)
  return hash >>> 0
}

function timestamp(previous = 0): number {
  return Math.max(Date.now() * 1000, previous + 1)
}

function stats(node: Node, bigint?: boolean): VfsStats | VfsBigIntStats {
  const dir = isDirectory(node)
  const link = isLink(node)
  const size = dir ? 0 : link ? encoder.encode(node.target).length : node.size
  return fileStats(node, bigint, 2n, dir, size, link, isFile(node) ? node.paths.size : 1)
}

export function fileStats(node: Metadata, bigint: boolean | undefined, dev: bigint, dir: boolean, size: number, link = false, nlink = 1): VfsStats | VfsBigIntStats {
  const time = new Date(node.time / 1000)
  const atime = node.atime ?? node.time
  const mode = (dir ? 0o040000 : link ? 0o120000 : 0o100000) | node.mode
  const methods = {
    isFile: () => !dir && !link, isDirectory: () => dir, isSymbolicLink: () => link,
    isFIFO: () => false, isSocket: () => false, isBlockDevice: () => false, isCharacterDevice: () => false,
  }
  if (!bigint) {
    const ms = node.time / 1000
    return {
      size, mode, ino: node.ino, mtime: time, mtimeMs: ms, ctimeMs: ms, atimeMs: atime / 1000, birthtimeMs: ms, ...methods,
    }
  }
  const ms = BigInt(Math.trunc(node.time / 1000))
  const ns = BigInt(node.time) * 1000n
  return {
    size: BigInt(size), mode: BigInt(mode), dev, ino: BigInt(node.ino), nlink: BigInt(nlink),
    mtime: time, ctime: time, atime: new Date(atime / 1000), birthtime: time,
    mtimeMs: ms, ctimeMs: ms, atimeMs: BigInt(Math.trunc(atime / 1000)), birthtimeMs: ms,
    mtimeNs: ns, ctimeNs: ns, atimeNs: BigInt(atime) * 1000n, birthtimeNs: ns, ...methods,
  }
}

function openMode(flags: string | number) {
  if (typeof flags === 'number') {
    const access = flags & 3
    return {
      readable: access !== 1, writable: access !== 0, append: !!(flags & 1024), truncate: !!(flags & 512),
      create: !!(flags & 64), exclusive: (flags & 192) === 192,
    }
  }
  if (!/^[rwa][+xs]*$/.test(flags) || new Set(flags.slice(1)).size !== flags.length - 1 || flags.startsWith('r') && flags.includes('x')) {
    throw Object.assign(new TypeError(`Invalid open flags: ${flags}`), { code: 'ERR_INVALID_ARG_VALUE' })
  }
  const base = flags[0]
  return {
    readable: base === 'r' || flags.includes('+'), writable: base !== 'r' || flags.includes('+'),
    append: base === 'a', truncate: base === 'w', create: base !== 'r', exclusive: flags.includes('x'),
  }
}

export function isWritableFlags(flags: string | number): boolean {
  const mode = openMode(flags)
  return mode.writable || mode.create || mode.truncate || mode.append
}

function readEncoding(bytes: Uint8Array, options?: VfsReadOptions): Uint8Array | string {
  const encoding = typeof options === 'string' ? options : options?.encoding
  return encoding ? decoder.decode(bytes) : bytes
}

function asBytes(data: string | Uint8Array): Uint8Array {
  return typeof data === 'string' ? encoder.encode(data) : data
}

function childPath(parent: string, name: string): string {
  return parent === '/' ? '/' + name : parent + '/' + name
}

function preloadPath(path: string): boolean {
  return path.startsWith(DSH_HOME + '/') && !path.startsWith(DSH_HOME + '/attachments/')
    && !path.startsWith(DSH_HOME + '/cache/')
}

/**
 * On reload the previous page's Worker still holds the lock until the browser finishes tearing it
 * down, which can take seconds on a loaded machine, so wait for it before blaming another tab.
 */
const STORE_LOCK_WAIT_MS = 5_000

async function lockStore(): Promise<() => Promise<void>> {
  const acquired = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const request = navigator.locks.request(STORE, { signal: AbortSignal.timeout(STORE_LOCK_WAIT_MS) }, async () => {
    acquired.resolve()
    await released.promise
  })
  void request.catch((error: unknown) => acquired.reject(error instanceof DOMException && error.name === 'TimeoutError'
    ? new Error('dsh-browser: Close the other tab using this browser workspace and reload.', { cause: error })
    : error))
  await acquired.promise
  return async () => { released.resolve(); await request }
}

async function readManifest(root: FileSystemDirectoryHandle, name: string): Promise<Manifest | undefined> {
  let file: File
  try {
    file = await (await root.getFileHandle(name)).getFile()
  } catch (error) {
    if (missing(error)) return undefined
    throw error
  }
  try {
    const { hash, data } = JSON.parse(await file.text()) as { hash: number; data: string }
    if (typeof data === 'string' && checksum(encoder.encode(data)) === hash) return JSON.parse(data) as Manifest
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
}

/**
 * Chromium never settles a pending `createSyncAccessHandle()` whose file handle is garbage-collected,
 * and minifiers turn `(await dir.getFileHandle(name)).createSyncAccessHandle()` into exactly that
 * temporary, so the file handle stays reachable until the call settles.
 */
async function openSyncHandle(file: FileSystemFileHandle): Promise<FileSystemSyncAccessHandle> {
  return await file.createSyncAccessHandle().finally(() => file)
}

async function remove(dir: FileSystemDirectoryHandle, name: string, recursive = false): Promise<void> {
  try { await dir.removeEntry(name, { recursive }) }
  catch (error) { if (!missing(error)) throw error }
}

export class OpfsVfs implements Vfs {
  readonly backend = 'opfs'
  private readonly entries = new Map<string, Node>()
  private readonly listeners = new Set<VfsMutationListener>()
  private readonly opened = new Set<FileNode>()
  private readonly idle = new Set<FileNode>()
  private readonly changed = new Set<FileNode>()
  private readonly garbage = new Set<FileNode>()
  private readonly reservations = new Map<string, FileNode>()
  private readonly saved = [new Set<number>(), new Set<number>()]
  private nextIno = 1
  private sequence = 0
  private revision = 0
  private committed = 0
  private timer?: ReturnType<typeof setTimeout>
  private flushing?: Promise<void>
  private disposed = false
  private guestMutation = false
  hostRevision = 0

  private constructor(
    private readonly storage: FileSystemDirectoryHandle,
    private readonly root: FileSystemDirectoryHandle,
    private readonly blobs: FileSystemDirectoryHandle,
    private readonly releaseLock: () => Promise<void>,
    private readonly onError: (error: unknown) => void,
  ) {}

  static async open(onError = (error: unknown) => console.error('OPFS flush failed:', error)): Promise<OpfsVfs> {
    const release = await lockStore()
    try {
      const storage = await navigator.storage.getDirectory()
      const root = await storage.getDirectoryHandle(STORE, { create: true })
      const blobs = await root.getDirectoryHandle('blobs', { create: true })
      const store = new OpfsVfs(storage, root, blobs, release, onError)
      await store.restore()
      return store
    } catch (error) {
      await release()
      throw error
    }
  }

  private async restore(): Promise<void> {
    const slots = await Promise.all(SLOTS.map(slot => readManifest(this.root, slot)))
    for (const [i, slot] of slots.entries()) {
      if (!slot) continue
      for (const node of slot.nodes) {
        this.nextIno = Math.max(this.nextIno, node.ino + 1)
        if (node.size !== undefined) this.saved[i].add(node.ino)
      }
    }
    const current = slots.filter(slot => slot !== undefined).sort((a, b) => b.sequence - a.sequence)[0]
    if (current) {
      this.sequence = current.sequence
      for (const { paths, size, target, ...metadata } of current.nodes) {
        const node: Node = target !== undefined ? { ...metadata, target } : size === undefined
          ? { ...metadata, children: new Set() }
          : { ...metadata, size, paths: new Set(paths), refs: 0, syncReaders: 0 }
        for (const path of paths) this.entries.set(path, node)
      }
      for (const path of this.entries.keys()) {
        if (path !== '/') this.directory(dirname(path)).children.add(basename(path))
      }
    } else {
      this.entries.set('/', { ino: this.nextIno++, mode: 0o755, time: timestamp(), children: new Set() })
    }
    this.mkdirSync(WORKSPACES, { recursive: true })
    this.mkdirSync(DSH_HOME, { recursive: true })
    this.mkdirSync(HOST_TMP, { recursive: true, mode: 0o1777 })
    for await (const name of (this.blobs as FileSystemDirectoryHandle & { keys(): AsyncIterable<string> }).keys()) {
      if (!this.saved.some(slot => slot.has(Number(name)))) await remove(this.blobs, name)
    }
    for (const child of [...this.directory(HOST_TMP).children]) {
      this.rmSync(HOST_TMP + '/' + child, { recursive: true, force: true })
    }
    for (const [path, node] of this.entries) {
      if (!isFile(node) || node.size > PRELOAD_LIMIT || node.preloaded || !preloadPath(path)) continue
      const file = await (await this.blobs.getFileHandle(String(node.ino))).getFile()
      if (file.size <= PRELOAD_LIMIT) node.preloaded = new Uint8Array(await file.arrayBuffer())
    }
    await this.flush()
  }

  resolvePath(raw: string, followFinal = true, recursive = false): { path: string; linked: boolean } {
    if (raw.includes('\0')) fail('EINVAL', raw)
    const exact = this.entries.get(raw)
    // A canonical entry cannot have a symlink ancestor: such an ancestor never has children.
    if (exact && (!isLink(exact) || !followFinal)) return { path: raw, linked: false }

    const components = raw.split('/').filter(Boolean)
    const trailing = raw.endsWith('/')
    let path = '/'
    let hops = 0
    for (let index = 0; index < components.length; index++) {
      const piece = components[index]!
      if (piece === '.') continue
      if (piece === '..') { path = dirname(path); continue }
      const next = childPath(path, piece)
      const node = this.entries.get(next)
      const more = index < components.length - 1
      if (node && isLink(node) && (more || followFinal || trailing)) {
        if (++hops > 40) fail('ELOOP', raw)
        if (node.target.startsWith('/')) path = '/'
        components.splice(index, 1, ...node.target.split('/').filter(Boolean))
        index--
        continue
      }
      if (node && (more || trailing) && !isDirectory(node)) fail('ENOTDIR', raw)
      if (!node && more && volume(next) && !recursive) fail('ENOENT', raw)
      path = next
    }
    return { path, linked: hops > 0 }
  }

  private get(path: string): Node {
    const node = this.entries.get(path)
    if (!node) fail('ENOENT', path)
    return node
  }

  private directory(path: string): Directory {
    const node = this.get(path)
    if (!isDirectory(node)) fail('ENOTDIR', path)
    return node
  }

  private add(path: string, node: Node): void {
    const parent = this.directory(dirname(path))
    this.entries.set(path, node)
    parent.children.add(basename(path))
    parent.time = timestamp(parent.time)
    if (isFile(node)) node.paths.add(path)
  }

  private detach(path: string, node: Node): void {
    const parent = this.directory(dirname(path))
    parent.children.delete(basename(path))
    parent.time = timestamp(parent.time)
    this.entries.delete(path)
    if (isFile(node)) node.paths.delete(path)
  }

  private newFile(mode = 0o644, ephemeral = false): FileNode {
    return {
      ino: this.nextIno++, mode: mode & 0o7777, time: timestamp(), size: 0, paths: new Set(), refs: 0, syncReaders: 0,
      ...(ephemeral ? { ephemeral: true } : {}), buffered: empty,
    }
  }

  private pathFile(path: string, create: boolean, exclusive: boolean): FileNode | undefined {
    const current = this.entries.get(path)
    if (current && exclusive) fail('EEXIST', path)
    if (current && isDirectory(current)) fail('EISDIR', path)
    if (current && isLink(current)) fail('ELOOP', path)
    if (!current && !create) fail('ENOENT', path)
    if (!current) this.directory(dirname(path))
    return current
  }

  private hold(node: FileNode): void {
    node.refs++
    this.idle.delete(node)
  }

  private release(node: FileNode): void {
    node.refs--
    if (node.refs !== 0) return
    if (node.handle) this.idle.add(node)
    if (!node.paths.size && !node.ephemeral) {
      this.garbage.add(node)
      this.schedule()
    }
  }

  private closeHandle(node: FileNode): void {
    if (node.handle) {
      // Snapshot a retained source only on eviction. Writes to a live OPFS
      // handle may arrive in many chunks and should not copy the whole file.
      if (node.syncReaders && node.paths.size && !this.disposed) {
        node.preloaded = this.read(node, 0, node.size, '')
      }
      if (this.changed.has(node)) {
        node.handle.flush()
        this.changed.delete(node)
      }
      node.handle.close()
    }
    node.handle = undefined
    this.opened.delete(node)
    this.idle.delete(node)
  }

  private async materialize(node: FileNode): Promise<void> {
    if (node.handle) return
    if (!node.opening) {
      // Reserve a sync access handle for the manifest, including while OPFS opens are in flight.
      if (this.opened.size >= HANDLE_LIMIT - 1) {
        const oldest = this.idle.values().next().value
        if (!oldest) fail('EMFILE', STORE)
        this.closeHandle(oldest)
      }
      this.opened.add(node)
      node.opening = (async () => {
        const handle = await openSyncHandle(await this.blobs.getFileHandle(String(node.ino), { create: node.buffered !== undefined }))
        try {
          if (this.disposed) fail('EBADF', STORE)
          if (node.buffered) {
            const bytes = node.buffered.subarray(0, node.size)
            handle.truncate(bytes.length)
            this.writeAll(handle, 0, bytes)
            this.changed.add(node)
            node.buffered = undefined
          }
          node.handle = handle
        } catch (error) {
          handle.close()
          throw error
        }
      })().catch(error => {
        this.opened.delete(node)
        if ((error as Error)?.name === 'QuotaExceededError') Object.assign(error as Error, { code: 'ENOSPC' })
        throw error
      }).finally(() => { node.opening = undefined })
    }
    await node.opening
  }

  async prepare<T>(path: string, flags: string | number, operation: () => T): Promise<T> {
    if (this.disposed) fail('EBADF', path)
    const raw = path
    const access = openMode(flags)
    for (;;) {
      path = this.resolvePath(raw, followOpenPath(flags)).path
      if (volume(path) === HOST_TMP) return operation()
      const entry = this.entries.get(path)
      if (entry && isDirectory(entry) && access.readable && !access.writable) return operation()
      const existing = this.pathFile(path, access.create, access.exclusive)
      let node = existing ?? this.reservations.get(path)
      if (!node) {
        node = this.newFile()
        this.reservations.set(path, node)
      }
      this.hold(node)
      try {
        await this.materialize(node)
        if (this.entries.get(path) === existing && this.resolvePath(raw, followOpenPath(flags)).path === path) return operation()
      } finally {
        this.release(node)
        if (!node.refs && this.reservations.get(path) === node) this.reservations.delete(path)
      }
    }
  }

  private writeAll(handle: FileSystemSyncAccessHandle, at: number, bytes: Uint8Array): void {
    const written = handle.write(bytes as Uint8Array<ArrayBuffer>, { at })
    if (written !== bytes.length) fail('ENOSPC', STORE)
  }

  private read(node: FileNode, position: number, length: number, path: string): Uint8Array {
    const count = Math.min(length, Math.max(0, node.size - position))
    const retained = node.buffered ?? node.preloaded
    if (!node.handle) {
      if (!retained) fail('ERR_DSH_VFS_DEFERRED', path)
      return retained.slice(position, position + count)
    }
    const bytes = new Uint8Array(count)
    return bytes.subarray(0, node.handle.read(bytes, { at: position }))
  }

  private write(node: FileNode, offset: number, bytes: Uint8Array, path: string): void {
    const size = Math.max(node.size, offset + bytes.length)
    if (node.handle) {
      this.writeAll(node.handle, offset, bytes)
    } else if (node.buffered || node.preloaded) {
      let buffer = node.buffered
      if (!buffer || size > buffer.length) {
        const capacity = buffer && buffer.length > 0 ? Math.max(size, buffer.length * 2) : Math.max(size, 4096)
        const next = new Uint8Array(capacity)
        next.set((buffer ?? node.preloaded!).subarray(0, node.size))
        buffer = next
        node.buffered = buffer
      } else if (offset > node.size) {
        buffer.fill(0, node.size, offset)
      }
      buffer.set(bytes, offset)
    } else fail('ERR_DSH_VFS_DEFERRED', path)
    node.size = size
    this.contentChanged(node)
  }

  private resize(node: FileNode, size: number, path: string): void {
    if (!Number.isSafeInteger(size) || size < 0) fail('EINVAL', path)
    if (node.handle) node.handle.truncate(size)
    else if (node.buffered || node.preloaded) {
      if (size === 0) {
        node.buffered = empty
      } else if (node.buffered && size <= node.buffered.length) {
        if (size > node.size) node.buffered.fill(0, node.size, size)
      } else {
        const buffer = new Uint8Array(size)
        buffer.set((node.buffered ?? node.preloaded!).subarray(0, Math.min(node.size, size)))
        node.buffered = buffer
      }
    } else fail('ERR_DSH_VFS_DEFERRED', path)
    node.size = size
    this.contentChanged(node)
  }

  /** Keep a module synchronously readable across OPFS handle eviction, until its owner unloads. */
  async retainSyncRead(path: string): Promise<() => void> {
    return this.prepare(path, 'r', () => {
      const node = this.get(this.resolvePath(path).path)
      if (!isFile(node)) fail('EISDIR', path)
      node.syncReaders++
      let released = false
      return () => {
        if (released) return
        released = true
        node.syncReaders--
        if (!node.syncReaders && !(node.size <= PRELOAD_LIMIT && [...node.paths].some(preloadPath))) {
          node.preloaded = undefined
        }
      }
    })
  }

  private contentChanged(node: FileNode): void {
    // Keep a small config file's sync-read snapshot current even when its handle is evicted.
    node.preloaded = !node.ephemeral && node.size <= PRELOAD_LIMIT && [...node.paths].some(preloadPath)
      ? this.read(node, 0, node.size, '') : undefined
    node.time = timestamp(node.time)
    if (!node.ephemeral) this.changed.add(node)
    for (const path of node.paths) this.publish({ kind: 'write', path, mode: node.mode, entryChanged: false })
  }

  openFileSync(path: string, flags: string | number = 'r', mode?: number): VfsOpenFile & { setTimes(times: FileTimes): void } {
    path = this.resolvePath(path, followOpenPath(flags)).path
    const access = openMode(flags)
    let node = this.pathFile(path, access.create, access.exclusive)
    if (!node) {
      const ephemeral = volume(path) === HOST_TMP
      node = this.reservations.get(path) ?? this.newFile(mode, ephemeral)
      node.mode = (mode ?? 0o644) & 0o7777
      this.add(path, node)
      this.reservations.delete(path)
      if (!node.ephemeral) this.changed.add(node)
      this.publish({ kind: 'write', path, mode: node.mode, entryChanged: true })
    } else if (access.truncate) {
      this.resize(node, 0, path)
    }
    const file = node
    this.hold(file)
    let closed = false
    const check = (allowed = true): void => { if (closed || !allowed) fail('EBADF', path) }
    return {
      ...access,
      read: (position, length) => { check(access.readable); return this.read(file, position, length, path) },
      write: (position, data) => {
        check(access.writable)
        this.write(file, access.append ? file.size : position, data, path)
        return data.length
      },
      truncate: size => { check(access.writable); this.resize(file, size, path) },
      chmod: permissions => { check(); this.chmod(file, permissions) },
      setTimes: times => { check(access.writable); this.setTimes(file, times) },
      stat: () => { check(); return stats(file) as VfsStats },
      statBigInt: () => { check(); return stats(file, true) as VfsBigIntStats },
      close: () => {
        if (closed) return
        closed = true
        this.release(file)
        if (access.writable && this.committed !== this.revision) this.schedule()
      },
    }
  }

  readFileSync(path: string, options?: VfsReadOptions): string | Uint8Array {
    const node = this.get(this.resolvePath(path).path)
    if (!isFile(node)) fail('EISDIR', path)
    return readEncoding(this.read(node, 0, node.size, path), options)
  }

  writeFileSync(path: string, data: string | Uint8Array, options?: VfsWriteOptions): void {
    const file = this.openFileSync(path, options?.flag ?? 'w', options?.mode)
    try { file.write(0, asBytes(data)) }
    finally { file.close?.() }
  }

  appendFileSync(path: string, data: string | Uint8Array): void { this.writeFileSync(path, data, { flag: 'a' }) }

  truncateSync(path: string, length = 0): void {
    const file = this.openFileSync(path, 'r+')
    try { file.truncate(length) }
    finally { file.close?.() }
  }

  existsSync(path: string): boolean {
    try { return this.entries.has(this.resolvePath(path).path) }
    catch { return false }
  }

  statSync(path: string, options?: VfsStatOptions): VfsStats | VfsBigIntStats {
    return stats(this.get(this.resolvePath(path).path), options?.bigint)
  }

  lstatSync(path: string, options?: VfsStatOptions): VfsStats | VfsBigIntStats {
    return stats(this.get(this.resolvePath(path, false).path), options?.bigint)
  }

  realpathSync(path: string): string {
    const key = this.resolvePath(path).path
    this.get(key)
    return key
  }

  readlinkSync(path: string): string {
    const node = this.get(this.resolvePath(path, false).path)
    if (!isLink(node)) fail('EINVAL', path)
    return node.target
  }

  symlinkSync(target: string, path: string): void {
    if (!target || target.includes('\0')) fail('EINVAL', target)
    path = this.resolvePath(path, false).path
    if (this.entries.has(path)) fail('EEXIST', path)
    const mode = 0o777
    this.add(path, { ino: this.nextIno++, mode, time: timestamp(), target })
    this.publish({ kind: 'write', path, mode, entryChanged: true })
  }

  private dirent(path: string, name: string): VfsDirent {
    const node = this.get(childPath(path, name))
    return {
      name, parentPath: path,
      isFile: () => isFile(node), isDirectory: () => isDirectory(node), isSymbolicLink: () => isLink(node),
    }
  }

  readdirSync(path: string, options?: { withFileTypes?: boolean }): string[] & VfsDirent[] {
    path = this.resolvePath(path).path
    const names = [...this.directory(path).children].sort()
    return (options?.withFileTypes ? names.map(name => this.dirent(path, name)) : names) as string[] & VfsDirent[]
  }

  mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): string | undefined {
    path = this.resolvePath(path, !!options?.recursive, options?.recursive).path
    const entry = this.entries.get(path)
    if (entry) {
      if (!isDirectory(entry) || !options?.recursive) fail('EEXIST', path)
      return undefined
    }
    const parent = dirname(path)
    const first = options?.recursive && !this.existsSync(parent) ? this.mkdirSync(parent, options) : undefined
    const mode = (options?.mode ?? 0o755) & 0o7777
    this.add(path, { ino: this.nextIno++, mode, time: timestamp(), children: new Set() })
    this.publish({ kind: 'mkdir', path, mode })
    return first ?? path
  }

  private chmod(node: Node, mode: number, path?: string): void {
    node.mode = mode & 0o7777
    node.time = timestamp(node.time)
    this.metadataChanged(node, path)
  }

  private setTimes(node: Node, times: FileTimes, path?: string): void {
    if (times.atime === undefined && times.mtime === undefined) return
    node.atime = times.atime ?? node.atime ?? node.time
    node.time = times.mtime ?? node.time
    this.metadataChanged(node, path)
  }

  setTimesSync(path: string, times: FileTimes): void {
    path = this.resolvePath(path).path
    this.setTimes(this.get(path), times, path)
  }

  private metadataChanged(node: Node, path?: string): void {
    // The VFS mutation interface uses chmod for metadata-only changes.
    for (const name of isFile(node) ? node.paths : [path!]) this.publish({ kind: 'chmod', path: name, mode: node.mode })
  }

  chmodSync(path: string, mode: number): void {
    path = this.resolvePath(path).path
    this.chmod(this.get(path), mode, path)
  }

  unlinkSync(path: string): void {
    path = this.resolvePath(path, false).path
    if (isDirectory(this.get(path))) fail('EISDIR', path)
    this.rmSync(path)
  }

  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void {
    try { path = this.resolvePath(path, false).path }
    catch (error) {
      if (options?.force && (error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    if (path === volume(path) || path === '/' || path === DSH_HOME) fail('EBUSY', path)
    const node = this.entries.get(path)
    if (!node) {
      if (!options?.force) fail('ENOENT', path)
      return
    }
    if (isDirectory(node)) {
      if (node.children.size && !options?.recursive) fail('ENOTEMPTY', path)
      for (const child of node.children) this.rmSync(path + '/' + child, options)
    }
    this.detach(path, node)
    if (isFile(node) && !node.paths.size && !node.ephemeral) this.garbage.add(node)
    this.publish({ kind: 'remove', path })
  }

  renameSync(from: string, to: string): void {
    from = this.resolvePath(from, false).path
    to = this.resolvePath(to, false).path
    if (volume(from) !== volume(to)) fail('EXDEV', to)
    if (!volume(from) || from === volume(from) || to === volume(to) || from === DSH_HOME || to === DSH_HOME) fail('EBUSY', from)
    const node = this.get(from)
    const previous = this.entries.get(to)
    if (node === previous) return
    if (to.startsWith(from + '/')) fail('EINVAL', to)
    this.directory(dirname(to))
    if (previous) {
      if (isDirectory(previous) !== isDirectory(node)) fail(isDirectory(previous) ? 'EISDIR' : 'ENOTDIR', to)
      this.rmSync(to)
    }
    const move = (source: string, target: string, item: Node): void => {
      if (isDirectory(item)) {
        this.entries.set(target, item)
        for (const name of item.children) {
          const childFrom = source + '/' + name
          move(childFrom, target + '/' + name, this.get(childFrom))
        }
      } else {
        if (isFile(item)) {
          item.paths.delete(source)
          item.paths.add(target)
        }
        this.entries.set(target, item)
      }
      this.entries.delete(source)
    }
    this.detach(from, node)
    this.add(to, node)
    if (isDirectory(node)) {
      for (const name of node.children) move(from + '/' + name, to + '/' + name, this.get(from + '/' + name))
    }
    this.publish({ kind: 'remove', path: from })
    this.publish(isDirectory(node)
      ? { kind: 'mkdir', path: to, mode: node.mode }
      : { kind: 'write', path: to, mode: node.mode, entryChanged: true })
  }

  linkSync(existing: string, next: string): void {
    existing = this.resolvePath(existing, false).path
    next = this.resolvePath(next, false).path
    if (volume(existing) !== volume(next)) fail('EXDEV', next)
    const node = this.get(existing)
    if (!isFile(node)) fail('EPERM', existing)
    if (this.entries.has(next)) fail('EEXIST', next)
    this.add(next, node)
    this.publish({ kind: 'write', path: next, mode: node.mode, entryChanged: true })
  }

  mkdtempSync(prefix: string): string {
    const path = prefix + crypto.randomUUID().slice(0, 6)
    this.mkdirSync(path, { mode: 0o700 })
    return path
  }

  seed(path: string, data: string | Uint8Array, options?: VfsSeedOptions): void {
    path = vfsPath(path)
    this.mkdirSync(dirname(path), { recursive: true })
    this.writeFileSync(path, data, options)
    const node = this.get(path)
    if (options?.mtimeMs !== undefined) node.time = Math.round(options.mtimeMs * 1000)
  }

  seedDirectory(path: string, options?: VfsSeedOptions): void {
    this.mkdirSync(path, { recursive: true, mode: options?.mode })
  }

  private snapshot(): SavedNode[] {
    const nodes = new Set<Node>()
    const directories = new Map<Node, string>()
    for (const [path, node] of this.entries) {
      if (volume(path) === HOST_TMP) continue
      nodes.add(node)
      if (!isFile(node)) directories.set(node, path)
    }
    return Array.from(nodes, node => ({
      ino: node.ino, mode: node.mode, time: node.time, atime: node.atime,
      ...(isFile(node) ? { paths: [...node.paths], size: node.size } : { paths: [directories.get(node)!] }),
      ...(isLink(node) ? { target: node.target } : {}),
    }))
  }

  usage(): { files: number; directories: number; bytes: number } {
    let files = 0, directories = 0, bytes = 0
    for (const node of new Set(this.entries.values())) {
      if (isDirectory(node)) directories++
      else if (isFile(node)) { files++; bytes += node.size }
    }
    return { files, directories, bytes }
  }

  private publish(mutation: VfsMutation): void {
    if (!this.guestMutation) this.hostRevision++
    if (volume(mutation.path) !== HOST_TMP) {
      this.revision++
      this.schedule()
    }
    for (const listener of this.listeners) {
      try { listener(mutation) }
      catch (error) { console.error('OPFS mutation observer failed', error) }
    }
  }

  fromGuest<T>(mutation: () => T): T {
    const previous = this.guestMutation
    this.guestMutation = true
    try { return mutation() }
    finally { this.guestMutation = previous }
  }

  subscribe(listener: VfsMutationListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private schedule(delay = 150): void {
    if (this.disposed || this.timer !== undefined && delay !== 0) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush().catch(this.onError) }, delay)
  }

  private async writeStoredFile(dir: FileSystemDirectoryHandle, name: string, bytes: Uint8Array): Promise<void> {
    const handle = await openSyncHandle(await dir.getFileHandle(name, { create: true }))
    try {
      handle.truncate(0)
      this.writeAll(handle, 0, bytes)
      handle.flush()
    } finally { handle.close() }
  }

  private async writeManifest(manifest: Manifest): Promise<void> {
    const data = JSON.stringify(manifest)
    const bytes = encoder.encode(JSON.stringify({ hash: checksum(encoder.encode(data)), data }))
    await this.writeStoredFile(this.root, SLOTS[manifest.sequence % 2], bytes)
  }

  async exportSnapshot() {
    await this.flush()
    const revision = this.revision
    const nodes = this.snapshot()
    const files: Record<string, Uint8Array> = {}
    for (const node of nodes) {
      if (node.size !== undefined) files[node.ino] = await this.promises.readFile(node.paths[0]) as Uint8Array
    }
    if (revision !== this.revision) throw new Error('Files changed during backup. Wait for active tasks to finish and try again.')
    return { nodes, files }
  }

  /** Write fresh blobs, then publish the next manifest in one step. The caller reloads on success. */
  async replaceSnapshot(snapshot: SavedNode[], files: Record<string, Uint8Array>): Promise<void> {
    const nodes: SavedNode[] = []
    try {
      for (const entry of snapshot) {
        const node = { ...entry, ino: this.nextIno++ }
        nodes.push(node)
        if (entry.size !== undefined) await this.writeStoredFile(this.blobs, String(node.ino), files[entry.ino])
      }
      await this.flush()
      if (this.disposed || this.flushing) fail('EBUSY', STORE)
      // Prevent an unload flush of the old in-memory tree from overwriting the restored one.
      this.disposed = true
      try {
        await this.writeManifest({ sequence: this.sequence + 1, nodes })
      } catch (error) {
        this.disposed = false
        this.schedule()
        throw error
      }
    } catch (error) {
      for (const node of nodes) if (node.size !== undefined) await remove(this.blobs, String(node.ino))
      throw error
    }
  }

  private async commit(): Promise<void> {
    while (this.committed !== this.revision || this.changed.size) {
      for (const node of this.changed) {
        if (!node.paths.size && !node.refs) {
          this.changed.delete(node)
          continue
        }
        this.hold(node)
        try {
          await this.materialize(node)
          node.handle!.flush()
          this.changed.delete(node)
        } finally { this.release(node) }
      }
      if (this.committed === this.revision) break
      const revision = this.revision
      const manifest = { sequence: this.sequence + 1, nodes: this.snapshot() }
      const slot = manifest.sequence % 2
      await this.writeManifest(manifest)
      this.saved[slot] = new Set(manifest.nodes.filter(node => node.size !== undefined).map(node => node.ino))
      this.sequence = manifest.sequence
      this.committed = revision
    }
    for (const node of this.garbage) {
      if (node.refs || this.saved.some(slot => slot.has(node.ino))) continue
      this.closeHandle(node)
      await remove(this.blobs, String(node.ino))
      this.garbage.delete(node)
    }
  }

  async flush(): Promise<void> {
    if (this.disposed) return
    do {
      clearTimeout(this.timer)
      this.timer = undefined
      this.flushing ??= this.commit().finally(() => { this.flushing = undefined })
      await this.flushing
    } while (!this.disposed && (this.committed !== this.revision || this.changed.size))
  }

  async close(): Promise<void> {
    try { await this.flush() }
    finally { await this.dispose() }
  }

  async clear(): Promise<void> {
    try {
      this.disposed = true
      clearTimeout(this.timer)
      this.timer = undefined
      await this.flushing?.catch(() => {})
      await this.closeAllHandles()
      await remove(this.storage, STORE, true)
    } finally { await this.dispose() }
  }

  private async closeAllHandles(): Promise<void> {
    while (this.opened.size) {
      const opening = [...this.opened].map(node => node.opening).filter(Boolean)
      if (opening.length) await Promise.allSettled(opening)
      for (const node of [...this.opened]) this.closeHandle(node)
    }
  }

  private async dispose(): Promise<void> {
    this.disposed = true
    clearTimeout(this.timer)
    this.timer = undefined
    try {
      await this.closeAllHandles()
    } finally { await this.releaseLock() }
  }

  whenReadable(): undefined { return undefined }

  private async open(path: string, flags = 'r', mode?: number): Promise<VfsFileHandle> {
    return await this.prepare(path, flags, () => {
      const node = this.entries.get(this.resolvePath(path, followOpenPath(flags)).path)
      const file = node && isDirectory(node) ? undefined : this.openFileSync(path, flags, mode)
      let position = 0
      let closed = false
      const check = () => { if (closed) fail('EBADF', path) }
      const descriptor = () => { check(); return file ?? fail('EISDIR', path) }
      const write = async (data: string | Uint8Array) => {
        const current = descriptor()
        if (current.append) position = current.stat().size
        const bytesWritten = current.write(position, asBytes(data))
        position += bytesWritten
        return { bytesWritten }
      }
      const sync = async () => { check(); await this.flush() }
      return {
        write,
        writeFile: async data => { await write(data) },
        readFile: async options => {
          const current = descriptor()
          const bytes = current.read(position, current.stat().size - position)
          position += bytes.length
          return readEncoding(bytes, options)
        },
        truncate: async (length = 0) => { descriptor().truncate(length) },
        chmod: async permissions => {
          check()
          if (file) file.chmod(permissions)
          else this.chmodSync(path, permissions)
        },
        stat: async options => {
          check()
          return file ? options?.bigint ? file.statBigInt() : file.stat() : this.statSync(path, options)
        },
        sync, datasync: sync,
        close: async () => {
          if (closed) return
          closed = true
          file?.close?.()
          if (file?.writable) await this.flush()
        },
      }
    })
  }

  private async opendir(path: string): Promise<VfsDir> {
    path = this.resolvePath(path).path
    const dirents = this.readdirSync(path, { withFileTypes: true })[Symbol.iterator]() as Iterator<VfsDirent>
    return {
      path, close: async () => {},
      read: async () => dirents.next().value ?? null,
      async *[Symbol.asyncIterator]() {
        for (let entry = dirents.next(); !entry.done; entry = dirents.next()) yield entry.value
      },
    }
  }

  readonly promises: Vfs['promises'] = {
    readFile: (path, options) => this.prepare(path, 'r', () => this.readFileSync(path, options)),
    writeFile: (path, data, options) => this.prepare(path, options?.flag ?? 'w', () => this.writeFileSync(path, data, options)),
    appendFile: (path, data) => this.prepare(path, 'a', () => this.appendFileSync(path, data)),
    truncate: (path, length) => this.prepare(path, 'r+', () => this.truncateSync(path, length)),
    mkdir: async (path, options) => this.mkdirSync(path, options),
    readdir: async (path, options) => this.readdirSync(path, options),
    stat: async (path, options) => this.statSync(path, options),
    lstat: async (path, options) => this.lstatSync(path, options),
    readlink: async path => this.readlinkSync(path),
    symlink: async (target, path) => this.symlinkSync(target, path),
    realpath: async path => this.realpathSync(path),
    access: async path => { this.realpathSync(path) },
    rename: async (from, to) => this.renameSync(from, to),
    link: async (from, to) => this.linkSync(from, to),
    chmod: async (path, mode) => this.chmodSync(path, mode),
    unlink: async path => this.unlinkSync(path),
    rm: async (path, options) => this.rmSync(path, options),
    mkdtemp: async prefix => this.mkdtempSync(prefix),
    open: (path, flags, mode) => this.open(path, flags, mode),
    opendir: path => this.opendir(path),
  }
}
