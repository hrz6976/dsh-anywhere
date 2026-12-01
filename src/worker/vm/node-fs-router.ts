/**
 * Routed `node:fs` and `node:fs/promises` layer for `dsh-host`.
 *
 * - Paths under `GUEST_ROOTS` (`/workspaces`, `/dsh/home/attachments`, `/tmp/dsh-guest`) route
 *   asynchronously to the guest `dsh-fsd` daemon over vsock (`GuestFsClient`).
 * - All other paths (`/dsh/bundles`, `/dsh/home/sessions`, `.credentials.yaml`, etc.) stay on
 *   host `MemoryVfs`.
 * - Adds upstream-missing exports (`promises.copyFile`, `realpathSync.native`) and records any
 *   synchronous `fs.*Sync` call targeting a guest root so Layer 0.3/1 can eliminate every sync
 *   boundary hazard systematically.
 */
import { Buffer } from 'buffer'
import * as baseFs from '#dsh-runtime/node/builtin_modules/implemented/fs.ts'
import { dirname } from '#dsh-runtime/node/builtin_modules/implemented/path.ts'
import { Readable, Writable } from '#dsh-runtime/node/builtin_modules/implemented/stream.ts'
import { requireActiveVfs } from '#dsh-runtime/storage/active.ts'
import { GUEST_ROOTS, getGuestFsClient } from './boot.ts'
import { GuestFsError, type GuestStat } from './fs-client.ts'

type PathArg = string | URL | Uint8Array
type EncodingOption = BufferEncoding | { encoding?: BufferEncoding | null } | null | undefined

export interface SyncCallRecord {
  readonly op: string
  readonly path: string
  readonly caller: string
}

const GUEST_ROOT_LIST: readonly string[] = Object.values(GUEST_ROOTS)
const MAX_SYNC_LOG = 200
const syncCallLog: SyncCallRecord[] = []
const textDecoder = new TextDecoder()
const textEncoder = new TextEncoder()

export function getGuestSyncCallLog(): readonly SyncCallRecord[] {
  return [...syncCallLog]
}

export function clearGuestSyncCallLog(): void {
  syncCallLog.length = 0
}

function recordGuestSyncCall(op: string, path: string): void {
  if (syncCallLog.length >= MAX_SYNC_LOG) syncCallLog.shift()
  const stackLines = (new Error().stack ?? '').split('\n').slice(2, 6).map(s => s.trim())
  syncCallLog.push({ op, path, caller: stackLines.join(' <- ') })
}

function asPath(path: PathArg): string {
  if (typeof path === 'string') return path
  if (path instanceof URL) return decodeURIComponent(path.pathname)
  return textDecoder.decode(path)
}

function normalizePosix(raw: string): string {
  let path = raw.replace(/\\/g, '/')
  if (!path.startsWith('/')) {
    const cwd = typeof process !== 'undefined' && typeof process.cwd === 'function' ? process.cwd() : '/'
    path = `${cwd.replace(/\/+$/, '')}/${path}`
  }
  const parts: string[] = []
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') { parts.pop(); continue }
    parts.push(seg)
  }
  return `/${parts.join('/')}`
}

export function isGuestPath(raw: PathArg): boolean {
  const norm = normalizePosix(asPath(raw))
  return GUEST_ROOT_LIST.some(root => norm === root || norm.startsWith(`${root}/`))
}

function encodingOf(options: EncodingOption): BufferEncoding | undefined {
  if (options === undefined || options === null) return undefined
  if (typeof options === 'string') return options
  return options.encoding ?? undefined
}

function toNodeErrno(error: unknown, syscall: string, path?: string): Error & { code: string; errno: number; syscall: string; path?: string } {
  if (error instanceof GuestFsError) {
    const codeMap: Record<string, string> = {
      FS_SANDBOX_DENIED: 'EACCES',
      FS_ALREADY_EXISTS: 'EEXIST',
      FS_NOT_FOUND: 'ENOENT',
      FS_TOO_LARGE: 'EFBIG',
    }
    const code = codeMap[error.code] ?? error.code
    const err = new Error(`${code}: ${error.message}`) as Error & { code: string; errno: number; syscall: string; path?: string }
    err.code = code
    err.errno = -Math.abs(error.errno || 5)
    err.syscall = syscall
    if (path !== undefined) err.path = path
    return err
  }
  const err = (error instanceof Error ? error : new Error(String(error))) as Error & { code: string; errno: number; syscall: string; path?: string }
  err.code ??= 'EIO'
  err.errno ??= -5
  err.syscall ??= syscall
  if (path !== undefined && err.path === undefined) err.path = path
  return err
}

function exdevError(syscall: string, from: string, to: string): Error & { code: string; errno: number; syscall: string; path: string; dest: string } {
  const err = new Error(`EXDEV: cross-device link not permitted, ${syscall} '${from}' -> '${to}'`) as Error & {
    code: string; errno: number; syscall: string; path: string; dest: string
  }
  err.code = 'EXDEV'
  err.errno = -18
  err.syscall = syscall
  err.path = from
  err.dest = to
  return err
}

function enoentError(syscall: string, path: string): Error & { code: string; errno: number; syscall: string; path: string } {
  const err = new Error(`ENOENT: no such file or directory, ${syscall} '${path}'`) as Error & {
    code: string; errno: number; syscall: string; path: string
  }
  err.code = 'ENOENT'
  err.errno = -2
  err.syscall = syscall
  err.path = path
  return err
}

function encodeInput(data: string | Uint8Array | ArrayBufferView, encoding?: BufferEncoding): Uint8Array {
  if (typeof data === 'string') {
    return encoding === undefined || encoding === 'utf8' || encoding === 'utf-8'
      ? textEncoder.encode(data)
      : new Uint8Array(Buffer.from(data, encoding))
  }
  if (data instanceof Uint8Array) return data
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

function decodeOutput(bytes: Uint8Array, encoding: BufferEncoding | undefined): Buffer | string {
  if (encoding === undefined) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (encoding === 'utf8' || encoding === 'utf-8') return textDecoder.decode(bytes)
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(encoding)
}

function modePredicates(mode: number) {
  const fmt = mode & 0o170000
  return {
    isFile: () => fmt === 0o100000,
    isDirectory: () => fmt === 0o040000,
    isSymbolicLink: () => fmt === 0o120000,
    isBlockDevice: () => fmt === 0o060000,
    isCharacterDevice: () => fmt === 0o020000,
    isFIFO: () => fmt === 0o010000,
    isSocket: () => fmt === 0o140000,
  }
}

export function toNodeStats(st: GuestStat, bigint = false) {
  const mtimeNs = BigInt(st.mtimeNs)
  const ctimeNs = BigInt(st.ctimeNs)
  const atimeNs = BigInt(st.atimeNs)
  const mtimeMs = Number(mtimeNs / 1_000_000n)
  const ctimeMs = Number(ctimeNs / 1_000_000n)
  const atimeMs = Number(atimeNs / 1_000_000n)
  const preds = modePredicates(st.mode)
  if (bigint) {
    return {
      dev: BigInt(st.dev),
      ino: BigInt(st.ino),
      mode: BigInt(st.mode),
      nlink: BigInt(st.nlink),
      uid: 0n,
      gid: 0n,
      rdev: 0n,
      size: BigInt(st.size),
      blksize: 4096n,
      blocks: BigInt(Math.ceil(st.size / 512)),
      atimeMs: BigInt(atimeMs),
      mtimeMs: BigInt(mtimeMs),
      ctimeMs: BigInt(ctimeMs),
      birthtimeMs: BigInt(ctimeMs),
      atimeNs,
      mtimeNs,
      ctimeNs,
      birthtimeNs: ctimeNs,
      atime: new Date(atimeMs),
      mtime: new Date(mtimeMs),
      ctime: new Date(ctimeMs),
      birthtime: new Date(ctimeMs),
      ...preds,
    }
  }
  return {
    dev: Number(st.dev),
    ino: Number(st.ino),
    mode: st.mode,
    nlink: st.nlink,
    uid: 0,
    gid: 0,
    rdev: 0,
    size: st.size,
    blksize: 4096,
    blocks: Math.ceil(st.size / 512),
    atimeMs,
    mtimeMs,
    ctimeMs,
    birthtimeMs: ctimeMs,
    atime: new Date(atimeMs),
    mtime: new Date(mtimeMs),
    ctime: new Date(ctimeMs),
    birthtime: new Date(ctimeMs),
    ...preds,
  }
}

class GuestDirent extends baseFs.Dirent {
  private readonly ltype: 'file' | 'directory' | 'symlink' | 'other'

  constructor(name: string, parentPath: string, ltype: 'file' | 'directory' | 'symlink' | 'other') {
    super(name, parentPath, ltype === 'file')
    this.ltype = ltype
  }

  override isFile(): boolean { return this.ltype === 'file' }
  override isDirectory(): boolean { return this.ltype === 'directory' }
  override isSymbolicLink(): boolean { return this.ltype === 'symlink' }
}

/** Async FileHandle over `dsh-fsd` supporting `open()` flags (`O_EXCL`, `O_CREAT`, `O_APPEND`, `O_TRUNC`). */
class GuestFileHandle {
  readonly fd = -1
  private closed = false
  private position = 0

  constructor(
    private readonly path: string,
    private readonly mode: number,
    private readonly appendMode: boolean,
  ) {}

  private ensureOpen(): void {
    if (this.closed) {
      const err = new Error(`EBADF: bad file descriptor, '${this.path}'`) as Error & { code: string; errno: number }
      err.code = 'EBADF'
      err.errno = -9
      throw err
    }
  }

  async read(
    buffer: Uint8Array,
    offset = 0,
    length = buffer.byteLength - offset,
    position?: number | null,
  ): Promise<{ bytesRead: number; buffer: Uint8Array }> {
    this.ensureOpen()
    const pos = position !== undefined && position !== null ? position : this.position
    const client = await getGuestFsClient()
    const { bytes } = await client.read(this.path, { offset: pos, length }).catch(e => { throw toNodeErrno(e, 'read', this.path) })
    buffer.set(bytes, offset)
    if (position === undefined || position === null) this.position = pos + bytes.byteLength
    return { bytesRead: bytes.byteLength, buffer }
  }

  async write(
    data: Uint8Array | string,
    offsetOrPosition?: number | BufferEncoding | null,
    lengthOrEncoding?: number | BufferEncoding,
    position?: number | null,
  ): Promise<{ bytesWritten: number; buffer: Uint8Array | string }> {
    this.ensureOpen()
    let slice: Uint8Array
    let targetPos: number | null = null
    if (typeof data === 'string') {
      const enc = typeof offsetOrPosition === 'string'
        ? offsetOrPosition
        : typeof lengthOrEncoding === 'string'
          ? lengthOrEncoding
          : undefined
      slice = encodeInput(data, enc)
      if (typeof offsetOrPosition === 'number') targetPos = offsetOrPosition
    } else {
      const off = typeof offsetOrPosition === 'number' ? offsetOrPosition : 0
      const len = typeof lengthOrEncoding === 'number' ? lengthOrEncoding : data.byteLength - off
      slice = data.subarray(off, off + len)
      if (typeof position === 'number') targetPos = position
    }
    const client = await getGuestFsClient()
    if (this.appendMode) {
      const { stat } = await client.append(this.path, slice, { mode: this.mode }).catch(e => { throw toNodeErrno(e, 'write', this.path) })
      this.position = stat.size
      return { bytesWritten: slice.byteLength, buffer: data }
    }
    const writePos = targetPos ?? this.position
    let existing: Uint8Array = new Uint8Array(0)
    try {
      existing = (await client.read(this.path)).bytes
    } catch {
      // File may not exist yet or be empty.
    }
    const end = writePos + slice.byteLength
    const merged = new Uint8Array(Math.max(existing.byteLength, end))
    merged.set(existing, 0)
    merged.set(slice, writePos)
    await client.writeAtomic(this.path, merged, { mode: this.mode, mkdirp: false }).catch(e => { throw toNodeErrno(e, 'write', this.path) })
    if (targetPos === null) this.position = end
    return { bytesWritten: slice.byteLength, buffer: data }
  }

  async readFile(options?: EncodingOption): Promise<Buffer | string> {
    this.ensureOpen()
    const client = await getGuestFsClient()
    const { bytes } = await client.read(this.path).catch(e => { throw toNodeErrno(e, 'read', this.path) })
    return decodeOutput(bytes, encodingOf(options))
  }

  async writeFile(data: string | Uint8Array, options?: EncodingOption): Promise<void> {
    this.ensureOpen()
    const client = await getGuestFsClient()
    const bytes = encodeInput(data, encodingOf(options))
    await client.writeAtomic(this.path, bytes, { mode: this.mode, mkdirp: false }).catch(e => { throw toNodeErrno(e, 'write', this.path) })
  }

  async stat(options?: { bigint?: boolean }) {
    this.ensureOpen()
    const client = await getGuestFsClient()
    const st = await client.stat(this.path).catch(e => { throw toNodeErrno(e, 'fstat', this.path) })
    if (st === null) throw enoentError('fstat', this.path)
    return toNodeStats(st, options?.bigint === true)
  }

  async truncate(len = 0): Promise<void> {
    this.ensureOpen()
    const client = await getGuestFsClient()
    await client.truncate(this.path, len).catch(e => { throw toNodeErrno(e, 'ftruncate', this.path) })
  }

  async chmod(mode: number): Promise<void> {
    this.ensureOpen()
    const client = await getGuestFsClient()
    await client.chmod(this.path, mode).catch(e => { throw toNodeErrno(e, 'fchmod', this.path) })
  }

  async sync(): Promise<void> { this.ensureOpen() }
  async datasync(): Promise<void> { this.ensureOpen() }

  createReadStream(options?: { start?: number; end?: number; highWaterMark?: number; encoding?: BufferEncoding }) {
    this.ensureOpen()
    return createGuestReadStream(this.path, options)
  }

  async close(): Promise<void> { this.closed = true }
  async [Symbol.asyncDispose](): Promise<void> { await this.close() }
}

function parseOpenFlags(flags: string | number | undefined): { create: boolean; excl: boolean; trunc: boolean; append: boolean; write: boolean } {
  if (typeof flags === 'number') {
    const c = baseFs.constants as Record<string, number>
    const create = (flags & (c.O_CREAT ?? 64)) !== 0
    const excl = (flags & (c.O_EXCL ?? 128)) !== 0
    const trunc = (flags & (c.O_TRUNC ?? 512)) !== 0
    const append = (flags & (c.O_APPEND ?? 1024)) !== 0
    const write = (flags & ((c.O_WRONLY ?? 1) | (c.O_RDWR ?? 2))) !== 0
    return { create, excl, trunc, append, write }
  }
  const f = flags ?? 'r'
  return {
    create: f.includes('w') || f.includes('a'),
    excl: f.includes('x'),
    trunc: f.includes('w'),
    append: f.includes('a'),
    write: f.includes('w') || f.includes('a') || f.includes('+'),
  }
}

function createGuestReadStream(
  path: string,
  options?: { start?: number; end?: number; highWaterMark?: number; encoding?: BufferEncoding; signal?: AbortSignal } | BufferEncoding,
) {
  const opts = typeof options === 'string' ? { encoding: options } : (options ?? {})
  const chunkSize = opts.highWaterMark ?? 65536
  let offset = opts.start ?? 0
  const end = opts.end
  let opened = false

  const stream = new Readable({
    encoding: opts.encoding,
    read() {
      void (async () => {
        try {
          if (opts.signal?.aborted) {
            stream.destroy(new Error('The operation was aborted'))
            return
          }
          const client = await getGuestFsClient()
          if (!opened) {
            const st = await client.stat(path).catch(e => { throw toNodeErrno(e, 'open', path) })
            if (st === null) throw enoentError('open', path)
            opened = true
            stream.emit('open', -1)
          }
          const remaining = end !== undefined ? (end - offset + 1) : chunkSize
          if (remaining <= 0) {
            stream.push(null)
            return
          }
          const toRead = Math.min(chunkSize, remaining)
          const { bytes } = await client.read(path, { offset, length: toRead }).catch(e => { throw toNodeErrno(e, 'read', path) })
          if (bytes.byteLength === 0) {
            stream.push(null)
            return
          }
          offset += bytes.byteLength
          stream.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
          if (bytes.byteLength < toRead || (end !== undefined && offset > end)) {
            stream.push(null)
          }
        } catch (error) {
          stream.destroy(error instanceof Error ? error : new Error(String(error)))
        }
      })()
    },
  })
  return stream
}

function createGuestWriteStream(
  path: string,
  options?: { flags?: string; mode?: number; encoding?: BufferEncoding } | BufferEncoding,
) {
  const opts = typeof options === 'string' ? { encoding: options } : (options ?? {})
  const chunks: Uint8Array[] = []
  const append = opts.flags?.startsWith('a') === true
  const mode = opts.mode ?? 0o644

  return new Writable({
    write(chunk: unknown, encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      chunks.push(encodeInput(chunk as string | Uint8Array, encoding))
      callback()
    },
    final(callback: (error?: Error | null) => void) {
      const total = chunks.reduce((n, c) => n + c.byteLength, 0)
      const merged = new Uint8Array(total)
      let at = 0
      for (const c of chunks) { merged.set(c, at); at += c.byteLength }
      void getGuestFsClient()
        .then(client => append ? client.append(path, merged, { mode }) : client.writeAtomic(path, merged, { mode, mkdirp: false }))
        .then(() => { callback() }, (e: unknown) => { callback(toNodeErrno(e, 'write', path)) })
    },
  })
}

async function copyAcrossStores(srcRaw: PathArg, dstRaw: PathArg): Promise<void> {
  const src = normalizePosix(asPath(srcRaw))
  const dst = normalizePosix(asPath(dstRaw))
  const srcGuest = isGuestPath(src)
  const dstGuest = isGuestPath(dst)
  if (srcGuest && dstGuest) {
    const client = await getGuestFsClient()
    await client.copyFile(src, dst).catch(e => { throw toNodeErrno(e, 'copyfile', dst) })
    return
  }
  const bytes = srcGuest
    ? (await (await getGuestFsClient()).read(src).catch(e => { throw toNodeErrno(e, 'open', src) })).bytes
    : await (async () => {
      await requireActiveVfs().whenReadable(src)
      return requireActiveVfs().readFileSync(src) as Uint8Array
    })()
  if (dstGuest) {
    const client = await getGuestFsClient()
    await client.writeAtomic(dst, bytes, { mkdirp: true }).catch(e => { throw toNodeErrno(e, 'copyfile', dst) })
  } else {
    baseFs.mkdirSync(dirname(dst), { recursive: true })
    baseFs.writeFileSync(dst, bytes)
  }
}

/** Read a file from either `MemoryVfs` or guest `dsh-fsd` (used by `src/worker/libreoffice-kit.ts`). */
export async function readRoutedFileBytes(path: string): Promise<Uint8Array> {
  const norm = normalizePosix(path)
  if (isGuestPath(norm)) {
    const client = await getGuestFsClient()
    const { bytes } = await client.read(norm).catch(e => { throw toNodeErrno(e, 'open', norm) })
    return bytes
  }
  const vfs = requireActiveVfs()
  await vfs.whenReadable(norm)
  return vfs.readFileSync(norm) as Uint8Array
}

/** Write a file to either `MemoryVfs` or guest `dsh-fsd` (used by `src/worker/libreoffice-kit.ts`). */
export async function writeRoutedFileBytes(path: string, bytes: Uint8Array, mode = 0o644): Promise<void> {
  const norm = normalizePosix(path)
  if (isGuestPath(norm)) {
    const client = await getGuestFsClient()
    await client.writeAtomic(norm, bytes, { mode, mkdirp: true }).catch(e => { throw toNodeErrno(e, 'write', norm) })
    return
  }
  const vfs = requireActiveVfs()
  vfs.mkdirSync(dirname(norm), { recursive: true })
  vfs.writeFileSync(norm, bytes, { mode })
}

let cachedModules: { fsModule: Record<string, unknown>; fsPromisesModule: Record<string, unknown> } | null = null

/** Build and memoize routed `node:fs` and `node:fs/promises` modules sharing one `promises` object. */
export function getRoutedNodeFsModules(): { fsModule: Record<string, unknown>; fsPromisesModule: Record<string, unknown> } {
  if (cachedModules !== null) return cachedModules

  const routedPromises = {
    readFile: async (path: PathArg, options?: EncodingOption): Promise<Buffer | string> => {
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) return await baseFs.promises.readFile(path, options)
      const client = await getGuestFsClient()
      const { bytes } = await client.read(norm).catch(e => { throw toNodeErrno(e, 'open', norm) })
      return decodeOutput(bytes, encodingOf(options))
    },

    writeFile: async (
      path: PathArg,
      data: string | Uint8Array,
      options?: { flag?: string; mode?: number; encoding?: BufferEncoding | null } | BufferEncoding | null,
    ): Promise<void> => {
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) return await baseFs.promises.writeFile(path, data, options as never)
      const flag = typeof options === 'object' && options !== null ? options.flag : undefined
      const mode = typeof options === 'object' && options !== null ? options.mode : undefined
      const bytes = encodeInput(data, encodingOf(options))
      const client = await getGuestFsClient()
      if (flag !== undefined && flag.startsWith('a')) {
        await client.append(norm, bytes, { mode }).catch(e => { throw toNodeErrno(e, 'open', norm) })
        return
      }
      await client.writeAtomic(norm, bytes, {
        mode,
        mkdirp: false,
        ...(flag !== undefined && flag.includes('x') ? { expectedKind: 'createIfAbsent' as const } : {}),
      }).catch(e => { throw toNodeErrno(e, 'open', norm) })
    },

    appendFile: async (path: PathArg, data: string | Uint8Array, options?: EncodingOption): Promise<void> => {
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) return await baseFs.promises.appendFile(path, data)
      const client = await getGuestFsClient()
      await client.append(norm, encodeInput(data, encodingOf(options))).catch(e => { throw toNodeErrno(e, 'open', norm) })
    },

    mkdir: async (path: PathArg, options?: { recursive?: boolean; mode?: number } | number): Promise<string | undefined> => {
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) return await baseFs.promises.mkdir(path, typeof options === 'number' ? { mode: options } : options)
      const opts = typeof options === 'number' ? { mode: options } : (options ?? {})
      const client = await getGuestFsClient()
      await client.mkdir(norm, { recursive: opts.recursive === true, mode: opts.mode }).catch(e => { throw toNodeErrno(e, 'mkdir', norm) })
      return opts.recursive ? norm : undefined
    },

    mkdtemp: async (prefix: string): Promise<string> => {
      const norm = normalizePosix(prefix)
      if (!isGuestPath(norm)) return await baseFs.promises.mkdtemp(prefix)
      const client = await getGuestFsClient()
      return await client.mkdtemp(norm).catch(e => { throw toNodeErrno(e, 'mkdtemp', norm) })
    },

    readdir: async (
      path: PathArg,
      options?: { withFileTypes?: boolean; encoding?: BufferEncoding } | BufferEncoding,
    ): Promise<string[] | baseFs.Dirent[]> => {
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) return await baseFs.promises.readdir(path, options)
      const client = await getGuestFsClient()
      const entries = await client.list(norm).catch(e => { throw toNodeErrno(e, 'scandir', norm) })
      const withTypes = typeof options === 'object' && options !== null && options.withFileTypes === true
      if (withTypes) return entries.map(e => new GuestDirent(e.name, norm, e.ltype))
      return entries.map(e => e.name)
    },

    stat: async (path: PathArg, options?: { bigint?: boolean }) => {
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) return await baseFs.promises.stat(path, options)
      const client = await getGuestFsClient()
      const st = await client.stat(norm).catch(e => { throw toNodeErrno(e, 'stat', norm) })
      if (st === null) throw enoentError('stat', norm)
      return toNodeStats(st, options?.bigint === true)
    },

    lstat: async (path: PathArg, options?: { bigint?: boolean }) => {
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) return await baseFs.promises.lstat(path, options)
      const client = await getGuestFsClient()
      const st = await client.lstat(norm).catch(e => { throw toNodeErrno(e, 'lstat', norm) })
      if (st === null) throw enoentError('lstat', norm)
      return toNodeStats(st, options?.bigint === true)
    },

    realpath: async (path: PathArg): Promise<string> => {
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) return await baseFs.promises.realpath(path)
      const client = await getGuestFsClient()
      const res = await client.resolve(norm).catch(e => { throw toNodeErrno(e, 'realpath', norm) })
      if (!res.exists) throw enoentError('realpath', norm)
      return res.targetKey
    },

    rm: async (path: PathArg, options?: { recursive?: boolean; force?: boolean }): Promise<void> => {
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) return await baseFs.promises.rm(path, options)
      const client = await getGuestFsClient()
      await client.rm(norm, options).catch(e => { throw toNodeErrno(e, 'rm', norm) })
    },

    unlink: async (path: PathArg): Promise<void> => {
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) return await baseFs.promises.unlink(path)
      const client = await getGuestFsClient()
      await client.unlink(norm).catch(e => { throw toNodeErrno(e, 'unlink', norm) })
    },

    rename: async (from: PathArg, to: PathArg): Promise<void> => {
      const src = normalizePosix(asPath(from))
      const dst = normalizePosix(asPath(to))
      const srcGuest = isGuestPath(src)
      const dstGuest = isGuestPath(dst)
      if (!srcGuest && !dstGuest) return await baseFs.promises.rename(from, to)
      if (srcGuest !== dstGuest) throw exdevError('rename', src, dst)
      const client = await getGuestFsClient()
      await client.rename(src, dst).catch(e => { throw toNodeErrno(e, 'rename', dst) })
    },

    access: async (path: PathArg): Promise<void> => {
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) return await baseFs.promises.access(path)
      const client = await getGuestFsClient()
      const st = await client.stat(norm).catch(e => { throw toNodeErrno(e, 'access', norm) })
      if (st === null) throw enoentError('access', norm)
    },

    chmod: async (path: PathArg, mode: number | string): Promise<void> => {
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) return await baseFs.promises.chmod(path, mode)
      const numeric = typeof mode === 'string' ? Number.parseInt(mode, 8) : mode
      const client = await getGuestFsClient()
      await client.chmod(norm, numeric).catch(e => { throw toNodeErrno(e, 'chmod', norm) })
    },

    copyFile: async (from: PathArg, to: PathArg): Promise<void> => {
      await copyAcrossStores(from, to)
    },

    cp: async (from: PathArg, to: PathArg, options?: { recursive?: boolean }): Promise<void> => {
      const src = normalizePosix(asPath(from))
      const dst = normalizePosix(asPath(to))
      if (!isGuestPath(src) && !isGuestPath(dst)) return await baseFs.promises.cp(from, to)
      const st = await routedPromises.lstat(src)
      if (st.isSymbolicLink()) {
        const realStat = await routedPromises.stat(src)
        if (!realStat.isDirectory()) {
          await copyAcrossStores(src, dst)
          return
        }
      }
      if (st.isDirectory()) {
        if (options?.recursive !== true) {
          const err = new Error(`EISDIR: cannot copy a directory without recursive: true, cp '${src}' -> '${dst}'`) as Error & { code: string; errno: number; syscall: string; path: string }
          err.code = 'EISDIR'
          err.errno = -21
          err.syscall = 'cp'
          err.path = src
          throw err
        }
        await routedPromises.mkdir(dst, { recursive: true })
        const names = await routedPromises.readdir(src) as string[]
        for (const name of names) {
          await routedPromises.cp(`${src}/${name}`, `${dst}/${name}`, options)
        }
        return
      }
      await copyAcrossStores(src, dst)
    },

    link: async (from: PathArg, to: PathArg): Promise<void> => {
      const src = normalizePosix(asPath(from))
      const dst = normalizePosix(asPath(to))
      const srcGuest = isGuestPath(src)
      const dstGuest = isGuestPath(dst)
      if (!srcGuest && !dstGuest) return await baseFs.promises.link(from, to)
      if (srcGuest !== dstGuest) throw exdevError('link', src, dst)
      const client = await getGuestFsClient()
      await client.link(src, dst).catch(e => { throw toNodeErrno(e, 'link', dst) })
    },

    open: async (path: PathArg, flags?: string | number, mode = 0o644) => {
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) return await baseFs.promises.open(path, flags as string | undefined, mode)
      const parsed = parseOpenFlags(flags)
      const client = await getGuestFsClient()
      if (parsed.create && parsed.excl) {
        await client.writeAtomic(norm, new Uint8Array(0), {
          mode,
          mkdirp: false,
          expectedKind: 'createIfAbsent',
        }).catch(e => { throw toNodeErrno(e, 'open', norm) })
      } else if (parsed.create && parsed.trunc) {
        await client.writeAtomic(norm, new Uint8Array(0), { mode, mkdirp: false }).catch(e => { throw toNodeErrno(e, 'open', norm) })
      } else if (!parsed.create) {
        const st = await client.stat(norm).catch(e => { throw toNodeErrno(e, 'open', norm) })
        if (st === null) throw enoentError('open', norm)
      }
      return new GuestFileHandle(norm, mode, parsed.append)
    },

    opendir: async (path: PathArg): Promise<baseFs.Dir> => {
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) return await baseFs.promises.opendir(path)
      const entries = await routedPromises.readdir(norm, { withFileTypes: true }) as baseFs.Dirent[]
      let index = 0
      const next = (): baseFs.Dirent | null => entries[index++] ?? null
      return {
        path: norm,
        read: async () => next(),
        close: async () => { index = entries.length },
        closeSync: () => { index = entries.length },
        async *[Symbol.asyncIterator]() {
          for (let entry = next(); entry !== null; entry = next()) yield entry
        },
      }
    },

    truncate: async (path: PathArg, length = 0): Promise<void> => {
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) return await baseFs.promises.truncate(path, length)
      const client = await getGuestFsClient()
      await client.truncate(norm, length).catch(e => { throw toNodeErrno(e, 'truncate', norm) })
    },

    watch: async function* (path: PathArg, options?: { signal?: AbortSignal }) {
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) {
        for await (const ev of baseFs.promises.watch(path, options)) yield ev
        return
      }
      const client = await getGuestFsClient()
      const queue: Array<{ eventType: 'rename' | 'change'; filename: string | null }> = []
      let wake: (() => void) | null = null
      let done = false
      const unwatch = await client.watch(norm, (ev) => {
        const isRename = (ev.mask & (0x100 | 0x200 | 0x40 | 0x80)) !== 0
        queue.push({ eventType: isRename ? 'rename' : 'change', filename: ev.name ?? null })
        wake?.()
        wake = null
      })
      const onAbort = () => { done = true; wake?.(); wake = null }
      options?.signal?.addEventListener('abort', onAbort, { once: true })
      try {
        while (!done && !options?.signal?.aborted) {
          if (queue.length > 0) {
            yield queue.shift()!
            continue
          }
          await new Promise<void>(resolve => { wake = resolve })
        }
      } finally {
        options?.signal?.removeEventListener('abort', onAbort)
        await unwatch()
      }
    },

    constants: baseFs.constants,
  }

  // Wrap every sync method so any accidental synchronous access to GUEST_ROOTS is recorded.
  const wrapSync1 = <T extends (...args: never[]) => unknown>(name: string, fn: T): T =>
    ((...args: unknown[]) => {
      const first = args[0]
      if ((typeof first === 'string' || first instanceof URL || first instanceof Uint8Array) && isGuestPath(first)) {
        recordGuestSyncCall(name, normalizePosix(asPath(first)))
      }
      return (fn as unknown as (...a: unknown[]) => unknown)(...args)
    }) as unknown as T

  const wrapSync2 = <T extends (...args: never[]) => unknown>(name: string, fn: T): T =>
    ((...args: unknown[]) => {
      for (const arg of args.slice(0, 2)) {
        if ((typeof arg === 'string' || arg instanceof URL || arg instanceof Uint8Array) && isGuestPath(arg)) {
          recordGuestSyncCall(name, normalizePosix(asPath(arg)))
        }
      }
      return (fn as unknown as (...a: unknown[]) => unknown)(...args)
    }) as unknown as T

  const routedRealpathSync = Object.assign(
    wrapSync1('realpathSync', baseFs.realpathSync),
    { native: wrapSync1('realpathSync.native', baseFs.realpathSync) },
  )

  const routedRealpath = Object.assign(
    (path: PathArg, optionsOrCb?: unknown, maybeCb?: unknown) => {
      const cb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as (err: Error | null, resolved?: string) => void
      const norm = normalizePosix(asPath(path))
      if (!isGuestPath(norm)) return (baseFs.realpath as (...a: unknown[]) => void)(path, optionsOrCb, maybeCb)
      void routedPromises.realpath(norm).then(
        resolved => { cb(null, resolved) },
        (err: unknown) => { cb(err instanceof Error ? err : new Error(String(err))) },
      )
    },
    {
      native(path: PathArg, optionsOrCb?: unknown, maybeCb?: unknown) {
        return routedRealpath(path, optionsOrCb, maybeCb)
      },
    },
  )

  const routedStat = (path: PathArg, optionsOrCb?: unknown, maybeCb?: unknown) => {
    const opts = typeof optionsOrCb === 'function' ? undefined : optionsOrCb as { bigint?: boolean } | undefined
    const cb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as (err: Error | null, stats?: unknown) => void
    const norm = normalizePosix(asPath(path))
    if (!isGuestPath(norm)) return (baseFs.stat as (...a: unknown[]) => void)(path, optionsOrCb, maybeCb)
    void routedPromises.stat(norm, opts).then(
      st => { cb(null, st) },
      (err: unknown) => { cb(err instanceof Error ? err : new Error(String(err))) },
    )
  }

  const routedLstat = (path: PathArg, optionsOrCb?: unknown, maybeCb?: unknown) => {
    const opts = typeof optionsOrCb === 'function' ? undefined : optionsOrCb as { bigint?: boolean } | undefined
    const cb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as (err: Error | null, stats?: unknown) => void
    const norm = normalizePosix(asPath(path))
    if (!isGuestPath(norm)) return (baseFs.lstat as (...a: unknown[]) => void)(path, optionsOrCb, maybeCb)
    void routedPromises.lstat(norm, opts).then(
      st => { cb(null, st) },
      (err: unknown) => { cb(err instanceof Error ? err : new Error(String(err))) },
    )
  }

  const routedCreateReadStream = (path: PathArg, options?: Parameters<typeof baseFs.createReadStream>[1]) => {
    const norm = normalizePosix(asPath(path))
    if (!isGuestPath(norm)) return baseFs.createReadStream(path, options)
    return createGuestReadStream(norm, options as Parameters<typeof createGuestReadStream>[1])
  }

  const routedCreateWriteStream = (path: PathArg, options?: Parameters<typeof baseFs.createWriteStream>[1]) => {
    const norm = normalizePosix(asPath(path))
    if (!isGuestPath(norm)) return baseFs.createWriteStream(path, options)
    return createGuestWriteStream(norm, options as Parameters<typeof createGuestWriteStream>[1])
  }

  const fsFace: Record<string, unknown> = {
    constants: baseFs.constants,
    promises: routedPromises,
    Dirent: baseFs.Dirent,
    FSWatcher: baseFs.FSWatcher,
    StatWatcher: baseFs.StatWatcher,
    ReadStream: baseFs.ReadStream,
    WriteStream: baseFs.WriteStream,
    readFileSync: wrapSync1('readFileSync', baseFs.readFileSync),
    writeFileSync: wrapSync1('writeFileSync', baseFs.writeFileSync),
    appendFileSync: wrapSync1('appendFileSync', baseFs.appendFileSync),
    existsSync: wrapSync1('existsSync', baseFs.existsSync),
    statSync: wrapSync1('statSync', baseFs.statSync),
    lstatSync: wrapSync1('lstatSync', baseFs.lstatSync),
    realpathSync: routedRealpathSync,
    chmodSync: wrapSync1('chmodSync', baseFs.chmodSync),
    readdirSync: wrapSync1('readdirSync', baseFs.readdirSync),
    mkdirSync: wrapSync1('mkdirSync', baseFs.mkdirSync),
    mkdtempSync: wrapSync1('mkdtempSync', baseFs.mkdtempSync),
    rmSync: wrapSync1('rmSync', baseFs.rmSync),
    unlinkSync: wrapSync1('unlinkSync', baseFs.unlinkSync),
    renameSync: wrapSync2('renameSync', baseFs.renameSync),
    accessSync: wrapSync1('accessSync', baseFs.accessSync),
    opendirSync: wrapSync1('opendirSync', baseFs.opendirSync),
    openHandleSync: wrapSync1('openHandleSync', baseFs.openHandleSync),
    linkSync: wrapSync2('linkSync', baseFs.linkSync),
    openSync: wrapSync1('openSync', baseFs.openSync),
    readSync: baseFs.readSync,
    writeSync: baseFs.writeSync,
    closeSync: baseFs.closeSync,
    stat: routedStat,
    lstat: routedLstat,
    realpath: routedRealpath,
    watch: baseFs.watch,
    watchFile: baseFs.watchFile,
    unwatchFile: baseFs.unwatchFile,
    createReadStream: routedCreateReadStream,
    createWriteStream: routedCreateWriteStream,
  }

  const fsModule = Object.freeze({
    ...fsFace,
    __esModule: true,
    default: Object.freeze({ ...fsFace }),
  })

  const fsPromisesModule = Object.freeze({
    ...routedPromises,
    Dirent: baseFs.Dirent,
    __esModule: true,
    default: routedPromises,
  })

  cachedModules = { fsModule, fsPromisesModule }
  return cachedModules
}
