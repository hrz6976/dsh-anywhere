/**
 * Host-side binary-framed vsock RPC client for `dsh-fsd`.
 *
 * Frame layout (both directions):
 *   [u32 headerLen LE] [u32 bodyLen LE] [UTF-8 JSON header] [raw body bytes]
 *
 * One client owns one resident `dsh-fsd` process spawned over `kwtty` pipes (`pty: false`).
 * Requests multiplex concurrently over a single stream while async `inotify` watch events push
 * immediately on the same stdout channel.
 */
import type { Subprocess, WorkerKernel } from 'unkernel/web'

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

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const EMPTY = new Uint8Array(0)

export class GuestFsClient {
  private readonly proc: Subprocess
  private readonly writer: WritableStreamDefaultWriter<Uint8Array | string>
  private readonly pending = new Map<number, PendingCall>()
  private readonly watchers = new Map<number, (event: GuestWatchEvent) => void>()
  private writeChain: Promise<void> = Promise.resolve()
  private nextId = 1
  private closed = false
  readonly closedPromise: Promise<void>

  private constructor(proc: Subprocess) {
    this.proc = proc
    this.writer = proc.stdin.getWriter()
    // Drain stderr so kwtty backpressure never stalls stdout.
    void proc.stderr.cancel().catch(() => {})
    this.closedPromise = this.readLoop()
  }

  static async spawn(kernel: WorkerKernel, binaryPath = '/usr/local/bin/dsh-fsd'): Promise<GuestFsClient> {
    const proc = await kernel.spawn(binaryPath, [], { pty: false, user: 'root' })
    const client = new GuestFsClient(proc)
    await client.ping()
    return client
  }

  private async readLoop(): Promise<void> {
    const reader = this.proc.stdout.getReader()
    let buf: Uint8Array<ArrayBufferLike> = new Uint8Array(0)
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value.byteLength === 0) continue
        if (buf.byteLength === 0) {
          buf = value
        } else {
          const merged = new Uint8Array(buf.byteLength + value.byteLength)
          merged.set(buf, 0)
          merged.set(value, buf.byteLength)
          buf = merged
        }
        let offset = 0
        while (buf.byteLength - offset >= 8) {
          const dv = new DataView(buf.buffer, buf.byteOffset + offset, 8)
          const hl = dv.getUint32(0, true)
          const bl = dv.getUint32(4, true)
          const frameLen = 8 + hl + bl
          if (buf.byteLength - offset < frameLen) break
          const hdrStr = decoder.decode(buf.subarray(offset + 8, offset + 8 + hl))
          const body = bl > 0 ? buf.slice(offset + 8 + hl, offset + frameLen) : EMPTY
          offset += frameLen
          this.handleFrame(hdrStr, body)
        }
        if (offset > 0) {
          buf = offset === buf.byteLength ? new Uint8Array(0) : buf.slice(offset)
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
    const frame = new Uint8Array(8 + hdrBytes.byteLength + body.byteLength)
    const dv = new DataView(frame.buffer)
    dv.setUint32(0, hdrBytes.byteLength, true)
    dv.setUint32(4, body.byteLength, true)
    frame.set(hdrBytes, 8)
    if (body.byteLength > 0) frame.set(body, 8 + hdrBytes.byteLength)

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.writeChain = this.writeChain
        .then(() => this.writer.write(frame))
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
    const { header, body } = await this.call({
      op: 'read',
      path,
      ...(opts.offset !== undefined ? { offset: opts.offset } : {}),
      ...(opts.length !== undefined ? { length: opts.length } : {}),
      ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
    })
    return { stat: header.stat as GuestStat, bytes: body }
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
    const { header } = await this.call({
      op: 'writeAtomic',
      path,
      ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
      ...(opts.mkdirp !== undefined ? { mkdirp: opts.mkdirp } : {}),
      ...(opts.expectedKind !== undefined ? { expectedKind: opts.expectedKind } : {}),
      ...(opts.expectedVersion !== undefined ? { expectedVersion: opts.expectedVersion } : {}),
      ...(opts.allowedRoots !== undefined ? { allowedRoots: [...opts.allowedRoots] } : {}),
    }, bytes)
    return {
      operation: header.operation === 'update' ? 'update' : 'create',
      stat: header.stat as GuestStat,
    }
  }

  async append(path: string, bytes: Uint8Array, opts: { mode?: number } = {}): Promise<{ stat: GuestStat }> {
    const { header } = await this.call({
      op: 'append',
      path,
      ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
    }, bytes)
    return { stat: header.stat as GuestStat }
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
    try { this.proc.kill('SIGTERM') } catch { /* ignore */ }
    await this.closedPromise.catch(() => {})
  }
}
