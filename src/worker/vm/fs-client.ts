/**
 * Host-side binary-framed vsock RPC client for `dsh-fsd`.
 *
 * Frame layout (both directions):
 *   [u32 headerLen LE] [u32 bodyLen LE] [UTF-8 JSON header] [raw body bytes]
 *
 * Connects directly over `AF_VSOCK` (`kernel.vsock.listen`, 64 KiB virtio-vsock packets with
 * credit flow control, zero `kwtty` pipe framing overhead) and falls back to `Subprocess` stdio
 * when `vsock` is absent. Large reads and atomic writes stream in bounded 4 MiB chunks so files
 * well over 128 MiB transfer cleanly with < 8 MiB guest daemon RSS.
 */
import type { Subprocess, Vsock, VsockConnection } from 'unkernel/web'

export interface SpawnableKernel {
  readonly vsock?: Vsock | undefined
  spawn(file: string, args: readonly string[], opts: { pty: false; user?: string }): Promise<Subprocess>
}

export interface GuestStat {
  readonly type: 'file' | 'directory' | 'symlink' | 'other'
  readonly version: string
  readonly dev: string
  readonly ino: string
  readonly size: number
  readonly mode: number
  readonly mtimeNs: string
  readonly ctimeNs: string
  readonly atimeNs: string
  readonly nlink: number
}

export interface GuestDirEntry {
  readonly name: string
  readonly targetKey: string
  readonly ltype: 'file' | 'directory' | 'symlink' | 'other'
  readonly stat?: GuestStat
}

export interface GuestWatchEvent {
  readonly mask: number
  readonly name?: string
}

export class GuestFsError extends Error {
  constructor(
    readonly code: string,
    readonly errno: number,
    message: string,
  ) {
    super(message)
    this.name = 'GuestFsError'
  }
}

interface PendingCall {
  resolve: (value: { header: Record<string, unknown>; body: Uint8Array }) => void
  reject: (error: Error) => void
}

/** Max payload per RPC frame (4 MiB), keeping `dsh-fsd` heap bounded regardless of file size. */
export const STREAM_CHUNK_BYTES = 4 * 1024 * 1024
const WRITE_SLICE_BYTES = 256 * 1024
const BASE_VSOCK_PORT = 2048

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const EMPTY = new Uint8Array(0)

export class GuestFsClient {
  private readonly proc: Subprocess
  private readonly conn: VsockConnection | null
  private readonly readable: ReadableStream<Uint8Array>
  private readonly writer: WritableStreamDefaultWriter<Uint8Array | string>
  private readonly pending = new Map<number, PendingCall>()
  private readonly watchers = new Map<number, (event: GuestWatchEvent) => void>()
  private writeChain: Promise<void> = Promise.resolve()
  private nextId = 1
  private closed = false
  readonly closedPromise: Promise<void>

  private constructor(proc: Subprocess, conn: VsockConnection | null) {
    this.proc = proc
    this.conn = conn
    if (conn !== null) {
      this.readable = conn.readable
      this.writer = conn.writable.getWriter()
      void proc.stdin.close().catch(() => {})
      void proc.stdout.cancel().catch(() => {})
      void proc.stderr.cancel().catch(() => {})
    } else {
      this.readable = proc.stdout
      this.writer = proc.stdin.getWriter()
      void proc.stderr.cancel().catch(() => {})
    }
    this.closedPromise = this.readLoop()
  }

  static async spawn(kernel: SpawnableKernel, binaryPath = '/usr/local/bin/dsh-fsd'): Promise<GuestFsClient> {
    const vsock = kernel.vsock
    if (vsock !== undefined) {
      const listener = vsock.listen(BASE_VSOCK_PORT)
      try {
        const proc = await kernel.spawn(binaryPath, ['--vsock', String(listener.port)], { pty: false, user: 'root' })
        const conn = await Promise.race([listener.accept(), proc.ended.then(() => null)])
        if (!conn) throw new Error('dsh-fsd exited before opening its vsock connection')
        const client = new GuestFsClient(proc, conn)
        await client.ping()
        return client
      } finally {
        listener.close()
      }
    }

    const proc = await kernel.spawn(binaryPath, [], { pty: false, user: 'root' })
    const client = new GuestFsClient(proc, null)
    await client.ping()
    return client
  }

  /**
   * Two-phase pre-allocated frame reader:
   * 1. Fill 8-byte `[u32 headerLen, u32 bodyLen]` prefix.
   * 2. Allocate exact `hdrBuf` and `bodyBuf` once per frame and copy incoming slices in O(1).
   */
  private async readLoop(): Promise<void> {
    const reader = this.readable.getReader()
    const prefix = new Uint8Array(8)
    const prefixDv = new DataView(prefix.buffer)
    let prefixFilled = 0
    let hl = 0
    let bl = 0
    let hdrBuf: Uint8Array = EMPTY
    let hdrFilled = 0
    let bodyBuf: Uint8Array = EMPTY
    let bodyFilled = 0

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        let off = 0
        while (off < value.byteLength) {
          if (prefixFilled < 8) {
            const take = Math.min(8 - prefixFilled, value.byteLength - off)
            prefix.set(value.subarray(off, off + take), prefixFilled)
            prefixFilled += take
            off += take
            if (prefixFilled < 8) continue
            hl = prefixDv.getUint32(0, true)
            bl = prefixDv.getUint32(4, true)
            if (bl > STREAM_CHUNK_BYTES) throw new Error('Oversized dsh-fsd response body')
            hdrBuf = hl > 0 ? new Uint8Array(hl) : EMPTY
            hdrFilled = 0
            bodyBuf = bl > 0 ? new Uint8Array(bl) : EMPTY
            bodyFilled = 0
          }
          if (hdrFilled < hl && off < value.byteLength) {
            const take = Math.min(hl - hdrFilled, value.byteLength - off)
            hdrBuf.set(value.subarray(off, off + take), hdrFilled)
            hdrFilled += take
            off += take
          }
          if (hdrFilled === hl && bodyFilled < bl && off < value.byteLength) {
            const take = Math.min(bl - bodyFilled, value.byteLength - off)
            bodyBuf.set(value.subarray(off, off + take), bodyFilled)
            bodyFilled += take
            off += take
          }
          if (prefixFilled === 8 && hdrFilled === hl && bodyFilled === bl) {
            const hdrStr = decoder.decode(hdrBuf)
            const finishedBody = bodyBuf
            prefixFilled = 0
            hdrBuf = EMPTY
            bodyBuf = EMPTY
            this.handleFrame(hdrStr, finishedBody)
          }
        }
      }
    } catch (error) {
      this.failAll(error instanceof Error ? error : new Error(String(error)))
    } finally {
      this.closed = true
      reader.releaseLock()
      this.failAll(new GuestFsError('ECONNRESET', 104, 'dsh-fsd connection closed'))
    }
  }

  private handleFrame(hdrStr: string, body: Uint8Array): void {
    let header: Record<string, unknown>
    try {
      header = JSON.parse(hdrStr) as Record<string, unknown>
    } catch {
      return
    }
    if (header.event === 'watch') {
      const watchId = Number(header.watchId)
      const listener = this.watchers.get(watchId)
      if (listener !== undefined) {
        listener({
          mask: Number(header.mask ?? 0),
          ...(typeof header.name === 'string' ? { name: header.name } : {}),
        })
      }
      return
    }
    const id = Number(header.id)
    const entry = this.pending.get(id)
    if (entry === undefined) return
    this.pending.delete(id)
    if (header.ok === true) {
      entry.resolve({ header, body })
    } else {
      entry.reject(new GuestFsError(
        typeof header.code === 'string' ? header.code : 'EIO',
        typeof header.errno === 'number' ? header.errno : 5,
        typeof header.message === 'string' ? header.message : 'dsh-fsd error',
      ))
    }
  }

  private failAll(error: Error): void {
    for (const entry of this.pending.values()) entry.reject(error)
    this.pending.clear()
    this.watchers.clear()
  }

  private call(payload: Record<string, unknown>, body: Uint8Array = EMPTY): Promise<{ header: Record<string, unknown>; body: Uint8Array }> {
    if (this.closed) {
      return Promise.reject(new GuestFsError('ECONNRESET', 104, 'dsh-fsd client is closed'))
    }
    const id = this.nextId++
    const hdrBytes = encoder.encode(JSON.stringify({ id, ...payload }))
    const head = new Uint8Array(8 + hdrBytes.byteLength)
    const dv = new DataView(head.buffer)
    dv.setUint32(0, hdrBytes.byteLength, true)
    dv.setUint32(4, body.byteLength, true)
    head.set(hdrBytes, 8)

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.writeChain = this.writeChain
        .then(async () => {
          await this.writer.write(head)
          for (let off = 0; off < body.byteLength; off += WRITE_SLICE_BYTES) {
            await this.writer.write(body.subarray(off, Math.min(off + WRITE_SLICE_BYTES, body.byteLength)))
          }
        })
        .catch((error: unknown) => {
          const entry = this.pending.get(id)
          if (entry !== undefined) {
            this.pending.delete(id)
            entry.reject(error instanceof Error ? error : new Error(String(error)))
          }
        })
    })
  }

  async ping(): Promise<{ pid: number; rssKb: number }> {
    const { header } = await this.call({ op: 'ping' })
    return { pid: Number(header.pid), rssKb: Number(header.rssKb) }
  }

  async resolve(path: string, cwd?: string): Promise<{ targetKey: string; exists: boolean; stat?: GuestStat }> {
    const { header } = await this.call({ op: 'resolve', path, ...(cwd !== undefined ? { cwd } : {}) })
    return {
      targetKey: String(header.targetKey),
      exists: header.exists === true,
      ...(header.stat !== undefined ? { stat: header.stat as GuestStat } : {}),
    }
  }

  async stat(path: string): Promise<GuestStat | null> {
    const { header } = await this.call({ op: 'stat', path })
    return header.exists === true ? header.stat as GuestStat : null
  }

  async lstat(path: string): Promise<GuestStat | null> {
    const { header } = await this.call({ op: 'lstat', path })
    return header.exists === true ? header.stat as GuestStat : null
  }

  async list(path: string): Promise<GuestDirEntry[]> {
    const { header } = await this.call({ op: 'list', path })
    return (header.entries ?? []) as GuestDirEntry[]
  }

  async read(
    path: string,
    opts: { offset?: number; length?: number; maxBytes?: number } = {},
  ): Promise<{ stat: GuestStat; bytes: Uint8Array }> {
    const offset = Math.max(0, opts.offset ?? 0)
    const length = opts.length !== undefined && opts.length >= 0 ? opts.length : Infinity
    const { header, body } = await this.call({
      op: 'read', path, offset, length: Math.min(length, STREAM_CHUNK_BYTES),
      ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
    })
    const stat = header.stat as GuestStat
    const total = Math.min(length, Math.max(0, stat.size - offset))
    if (body.byteLength === total) return { stat, bytes: body }

    const bytes = new Uint8Array(total)
    bytes.set(body)
    let filled = body.byteLength
    while (filled < total) {
      const next = await this.call({
        op: 'read', path, offset: offset + filled, length: Math.min(STREAM_CHUNK_BYTES, total - filled),
      })
      if ((next.header.stat as GuestStat).version !== stat.version || next.body.byteLength === 0) {
        throw new GuestFsError('FS_STALE_VERSION', 11, 'file changed during chunked read')
      }
      bytes.set(next.body, filled)
      filled += next.body.byteLength
    }
    return { stat, bytes }
  }

  async writeAtomic(
    path: string,
    bytes: Uint8Array,
    opts: {
      mode?: number
      mkdirp?: boolean
      expectedKind?: 'createIfAbsent' | 'replaceIfVersion'
      expectedVersion?: string
      allowedRoots?: readonly string[]
    } = {},
  ): Promise<{ operation: 'create' | 'update'; stat: GuestStat }> {
    const meta = {
      path,
      ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
      ...(opts.mkdirp !== undefined ? { mkdirp: opts.mkdirp } : {}),
      ...(opts.expectedKind !== undefined ? { expectedKind: opts.expectedKind } : {}),
      ...(opts.expectedVersion !== undefined ? { expectedVersion: opts.expectedVersion } : {}),
      ...(opts.allowedRoots !== undefined ? { allowedRoots: [...opts.allowedRoots] } : {}),
    }

    if (bytes.byteLength <= STREAM_CHUNK_BYTES) {
      const { header } = await this.call({ op: 'writeAtomic', ...meta }, bytes)
      return {
        operation: header.operation === 'update' ? 'update' : 'create',
        stat: header.stat as GuestStat,
      }
    }

    const { header: beginHdr } = await this.call({ op: 'writeBegin', ...meta })
    const writeId = Number(beginHdr.writeId)
    try {
      for (let off = 0; off < bytes.byteLength; off += STREAM_CHUNK_BYTES) {
        const chunk = bytes.subarray(off, Math.min(off + STREAM_CHUNK_BYTES, bytes.byteLength))
        await this.call({ op: 'writeChunk', writeId }, chunk)
      }
      const { header: commitHdr } = await this.call({ op: 'writeCommit', writeId })
      return {
        operation: commitHdr.operation === 'update' ? 'update' : 'create',
        stat: commitHdr.stat as GuestStat,
      }
    } catch (err) {
      await this.call({ op: 'writeAbort', writeId }).catch(() => {})
      throw err
    }
  }

  async writeAt(path: string, bytes: Uint8Array, position: number): Promise<void> {
    for (let off = 0; off < bytes.byteLength; off += STREAM_CHUNK_BYTES) {
      await this.call({ op: 'writeAt', path, offset: position + off }, bytes.subarray(off, off + STREAM_CHUNK_BYTES))
    }
  }

  async append(path: string, bytes: Uint8Array, opts: { mode?: number } = {}): Promise<{ stat: GuestStat }> {
    const meta = {
      op: 'append',
      path,
      ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
    }
    if (bytes.byteLength <= STREAM_CHUNK_BYTES) {
      const { header } = await this.call(meta, bytes)
      return { stat: header.stat as GuestStat }
    }
    let lastStat!: GuestStat
    for (let off = 0; off < bytes.byteLength; off += STREAM_CHUNK_BYTES) {
      const chunk = bytes.subarray(off, Math.min(off + STREAM_CHUNK_BYTES, bytes.byteLength))
      const { header } = await this.call(meta, chunk)
      lastStat = header.stat as GuestStat
    }
    return { stat: lastStat }
  }

  async mkdir(path: string, opts: { recursive?: boolean; mode?: number } = {}): Promise<void> {
    await this.call({
      op: 'mkdir',
      path,
      ...(opts.recursive !== undefined ? { recursive: opts.recursive } : {}),
      ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
    })
  }

  async mkdtemp(prefix: string): Promise<string> {
    const { header } = await this.call({ op: 'mkdtemp', prefix })
    return String(header.path)
  }

  async unlink(path: string, opts: { expectedVersion?: string; allowedRoots?: readonly string[] } = {}): Promise<void> {
    await this.call({
      op: 'unlink',
      path,
      ...(opts.expectedVersion !== undefined ? { expectedVersion: opts.expectedVersion } : {}),
      ...(opts.allowedRoots !== undefined ? { allowedRoots: [...opts.allowedRoots] } : {}),
    })
  }

  async rm(path: string, opts: { recursive?: boolean; force?: boolean } = {}): Promise<void> {
    await this.call({
      op: 'rm',
      path,
      ...(opts.recursive !== undefined ? { recursive: opts.recursive } : {}),
      ...(opts.force !== undefined ? { force: opts.force } : {}),
    })
  }

  async rename(src: string, dst: string): Promise<void> {
    await this.call({ op: 'rename', src, dst })
  }

  async copyFile(src: string, dst: string): Promise<void> {
    await this.call({ op: 'copyFile', src, dst })
  }

  async link(src: string, dst: string): Promise<void> {
    await this.call({ op: 'link', src, dst })
  }

  async chmod(path: string, mode: number): Promise<void> {
    await this.call({ op: 'chmod', path, mode })
  }

  async truncate(path: string, len: number): Promise<void> {
    await this.call({ op: 'truncate', path, len })
  }

  async watch(path: string, onEvent: (event: GuestWatchEvent) => void): Promise<() => Promise<void>> {
    const { header } = await this.call({ op: 'watch', path })
    const watchId = Number(header.watchId)
    this.watchers.set(watchId, onEvent)
    return async () => {
      this.watchers.delete(watchId)
      if (!this.closed) {
        await this.call({ op: 'unwatch', watchId }).catch(() => {})
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    try { await this.writer.close() } catch { /* ignore */ }
    try { this.conn?.close() } catch { /* ignore */ }
    try { this.proc.kill('SIGTERM') } catch { /* ignore */ }
    await this.closedPromise.catch(() => {})
  }
}
