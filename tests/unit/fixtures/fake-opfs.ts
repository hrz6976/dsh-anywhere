import { vi } from 'vitest'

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

export class FakeOpfs {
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
