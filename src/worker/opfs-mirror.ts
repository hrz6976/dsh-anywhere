/**
 * Durable write-behind mirror and pre-boot hydrator for MemoryVfs.
 *
 * Persists `/dsh/home/**` and `/dsh/workspace/**` using OPFS `FileSystemSyncAccessHandle` inside
 * the Dedicated Worker. Where OPFS sync handles are unavailable (some private-browsing modes) the
 * app still runs, memory-only, and the Browser panel says so.
 *
 * `home/cordis.patch.yml` starts as the image's copy (browser platform rows) and then receives the
 * user's settings edits, so it is persisted too. A stored copy is only restored while it still
 * carries the browser-required rows; otherwise the image's copy wins (see `BROWSER_PATCH_MARKERS`).
 *
 * POSIX mode bits (such as `0o600` required by `dsh-credentials-local` on `.credentials.yaml`)
 * are preserved in a lightweight metadata map because OPFS does not natively store POSIX modes.
 */
import type { MemoryVfs, VfsMutation, VfsMutationSink } from '#dsh-runtime/index.ts'

export type StorageBackendKind = 'opfs' | 'memory'

export interface DurableVfsMirror {
  readonly backend: StorageBackendKind
  readonly sink: VfsMutationSink
  hydrate(vfs: MemoryVfs, root: string): Promise<{ files: number; directories: number; seededDefaultWorkspace: boolean }>
  flush(): Promise<void>
  clear(): Promise<void>
}

const PERSISTED_PREFIXES = ['home/', 'workspace/'] as const
const PLATFORM_HOME_PATCH = 'home/cordis.patch.yml'
const OPFS_ROOT_DIR = 'dsh-vfs-v1'
const OPFS_MODES_FILE = '.dsh-modes.json'
const DEFAULT_WORKSPACE_ID = '00000000-0000-4000-8000-000000000001'

/** Rows `scripts/build.ts` writes into the image's home patch that the browser cannot run without. */
const BROWSER_PATCH_MARKERS = ['compression: none', 'fetchProvider: deepseek-fetch-api'] as const

function keepsBrowserRows(bytes: Uint8Array): boolean {
  const text = new TextDecoder().decode(bytes)
  return BROWSER_PATCH_MARKERS.every(marker => text.includes(marker))
}

/** Convert an absolute VFS path under `root` to a persisted relative path, or null if not persisted. */
function toRelativePersistedPath(absPath: string, root: string): string | null {
  const prefix = root.endsWith('/') ? root : `${root}/`
  if (!absPath.startsWith(prefix)) return null
  const rel = absPath.slice(prefix.length).replace(/^\/+|\/+$/g, '')
  if (rel === '') return null
  if (rel === 'home' || rel === 'workspace') return rel
  if (PERSISTED_PREFIXES.some(p => rel.startsWith(p))) return rel
  return null
}

/** Ensure a default `~/workspaces/default` workspace is registered on first launch if none exists yet. */
function seedDefaultWorkspaceIfMissing(vfs: MemoryVfs, root: string, mirror: DurableVfsMirror): boolean {
  const workspaceJsonPath = `${root}/home/storages/workspace.json`
  if (vfs.existsSync(workspaceJsonPath)) return false

  const now = new Date().toISOString()
  const workspacePath = `${root}/home/workspaces/default`
  for (const dir of [`${root}/home/workspaces`, workspacePath]) {
    vfs.seedDirectory(dir, { mode: 0o755 })
    mirror.sink.record({ kind: 'mkdir', path: dir, mode: 0o755 })
  }

  const readmePath = `${workspacePath}/README.md`
  if (!vfs.existsSync(readmePath)) {
    const readmeBytes = new TextEncoder().encode(
      '# DeepSeek Harness Browser Workspace\n\n'
      + 'This workspace (`~/workspaces/default`) lives in your browser\'s private storage (OPFS).\n\n'
      + '- Add an API key in **Settings → Models** to start chatting with DeepSeek.\n'
      + '- Right-click a folder in the Files panel to upload files or download it as a ZIP.\n'
      + '- Files you create or edit here survive reloads and Home Screen restarts.\n',
    )
    vfs.seed(readmePath, readmeBytes, { mode: 0o644 })
    mirror.sink.record({ kind: 'write', path: readmePath, bytes: readmeBytes, mode: 0o644, entryChanged: true })
  }

  const workspaceDoc = {
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      defaultWorkspaceId: DEFAULT_WORKSPACE_ID,
      workspaceIds: [DEFAULT_WORKSPACE_ID],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: {
      workspaces: {
        [DEFAULT_WORKSPACE_ID]: {
          path: workspacePath,
          title: 'default',
          sessionIds: [],
          createdAt: now,
          updatedAt: now,
        },
      },
    },
  }
  const jsonBytes = new TextEncoder().encode(`${JSON.stringify(workspaceDoc, null, 2)}\n`)
  vfs.seed(workspaceJsonPath, jsonBytes, { mode: 0o644 })
  mirror.sink.record({ kind: 'write', path: workspaceJsonPath, bytes: jsonBytes, mode: 0o644, entryChanged: true })
  return true
}

// ---------------------------------------------------------------------------
// OPFS Backend (Primary — Dedicated Worker FileSystemSyncAccessHandle)
// ---------------------------------------------------------------------------

interface SyncAccessHandleLike {
  getSize(): number
  truncate(newSize: number): void
  read(buffer: ArrayBufferView, options?: { at?: number }): number
  write(buffer: ArrayBufferView, options?: { at?: number }): number
  flush(): void
  close(): void
}

interface WorkerFileHandleLike extends FileSystemFileHandle {
  createSyncAccessHandle(): Promise<SyncAccessHandleLike>
}

async function probeOpfsSync(): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null
    const storageRoot = await navigator.storage.getDirectory()
    const probeHandle = await storageRoot.getFileHandle('.dsh-opfs-probe', { create: true }) as WorkerFileHandleLike
    if (typeof probeHandle.createSyncAccessHandle !== 'function') return null
    const sync = await probeHandle.createSyncAccessHandle()
    sync.close()
    await storageRoot.removeEntry('.dsh-opfs-probe')
    return await storageRoot.getDirectoryHandle(OPFS_ROOT_DIR, { create: true })
  } catch {
    return null
  }
}

class OpfsMirror implements DurableVfsMirror {
  readonly backend: StorageBackendKind = 'opfs'
  private rootDir: FileSystemDirectoryHandle
  private vfsRoot = '/dsh'
  private modes: Record<string, number> = {}
  private modesDirty = false
  private queue: Promise<void> = Promise.resolve()
  private broken = false

  constructor(rootDir: FileSystemDirectoryHandle) {
    this.rootDir = rootDir
  }

  readonly sink: VfsMutationSink = {
    record: (mutation: VfsMutation): void => {
      if (this.broken) return
      const rel = toRelativePersistedPath(mutation.path, this.vfsRoot)
      if (rel === null) return
      // Snapshot bytes immediately because the caller may mutate buffers later.
      const snapshot: VfsMutation = mutation.kind === 'write'
        ? { ...mutation, bytes: new Uint8Array(mutation.bytes) }
        : mutation
      this.enqueue(() => this.applyMutation(rel, snapshot))
    },
    flush: async (): Promise<void> => {
      await this.flush()
    },
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(async () => {
      if (this.broken) return
      try {
        await task()
      } catch (err) {
        console.error('[dsh-browser] OPFS mirror write failed; stopping durable mirroring:', err)
        this.broken = true
      }
    })
  }

  private async getParentDir(rel: string, create: boolean): Promise<{ dir: FileSystemDirectoryHandle; name: string } | null> {
    const parts = rel.split('/').filter(Boolean)
    if (parts.length === 0) return null
    const name = parts.pop()!
    let dir = this.rootDir
    for (const seg of parts) {
      try {
        dir = await dir.getDirectoryHandle(seg, { create })
      } catch {
        return null
      }
    }
    return { dir, name }
  }

  private async writeHandleBytes(handle: WorkerFileHandleLike, bytes: Uint8Array, appendedFrom?: number): Promise<void> {
    const sync = await handle.createSyncAccessHandle()
    try {
      const currentSize = sync.getSize()
      if (appendedFrom !== undefined && appendedFrom >= 0 && appendedFrom === currentSize && bytes.byteLength >= appendedFrom) {
        const tail = bytes.subarray(appendedFrom)
        if (tail.byteLength > 0) {
          sync.write(tail, { at: appendedFrom })
        }
      } else {
        sync.truncate(0)
        if (bytes.byteLength > 0) {
          sync.write(bytes, { at: 0 })
        }
      }
      sync.flush()
    } finally {
      sync.close()
    }
  }

  private async saveModesIfDirty(): Promise<void> {
    if (!this.modesDirty || this.broken) return
    this.modesDirty = false
    const handle = await this.rootDir.getFileHandle(OPFS_MODES_FILE, { create: true }) as WorkerFileHandleLike
    const encoded = new TextEncoder().encode(JSON.stringify(this.modes))
    await this.writeHandleBytes(handle, encoded)
  }

  private async loadModes(): Promise<void> {
    try {
      const handle = await this.rootDir.getFileHandle(OPFS_MODES_FILE) as WorkerFileHandleLike
      const sync = await handle.createSyncAccessHandle()
      try {
        const size = sync.getSize()
        if (size === 0) return
        const buf = new Uint8Array(size)
        sync.read(buf, { at: 0 })
        const parsed = JSON.parse(new TextDecoder().decode(buf)) as Record<string, number>
        if (parsed && typeof parsed === 'object') this.modes = parsed
      } finally {
        sync.close()
      }
    } catch {
      this.modes = {}
    }
  }

  private async applyMutation(rel: string, mutation: VfsMutation): Promise<void> {
    switch (mutation.kind) {
      case 'mkdir': {
        const parts = rel.split('/').filter(Boolean)
        let dir = this.rootDir
        for (const seg of parts) {
          dir = await dir.getDirectoryHandle(seg, { create: true })
        }
        if (this.modes[rel] !== mutation.mode) {
          this.modes[rel] = mutation.mode
          this.modesDirty = true
        }
        return
      }
      case 'write': {
        const target = await this.getParentDir(rel, true)
        if (target === null) return
        const fh = await target.dir.getFileHandle(target.name, { create: true }) as WorkerFileHandleLike
        await this.writeHandleBytes(fh, mutation.bytes, mutation.appendedFrom)
        if (this.modes[rel] !== mutation.mode) {
          this.modes[rel] = mutation.mode
          this.modesDirty = true
        }
        return
      }
      case 'chmod': {
        if (this.modes[rel] !== mutation.mode) {
          this.modes[rel] = mutation.mode
          this.modesDirty = true
        }
        return
      }
      case 'remove': {
        const target = await this.getParentDir(rel, false)
        if (target !== null) {
          try {
            await target.dir.removeEntry(target.name, { recursive: true })
          } catch {
            // Entry already removed
          }
        }
        const prefix = `${rel}/`
        for (const key of Object.keys(this.modes)) {
          if (key === rel || key.startsWith(prefix)) {
            delete this.modes[key]
            this.modesDirty = true
          }
        }
        return
      }
    }
  }

  async hydrate(vfs: MemoryVfs, root: string): Promise<{ files: number; directories: number; seededDefaultWorkspace: boolean }> {
    this.vfsRoot = root
    await this.loadModes()
    let files = 0
    let directories = 0

    const walk = async (dir: FileSystemDirectoryHandle, relPrefix: string): Promise<void> => {
      const iter = (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()
      for await (const [name, handle] of iter) {
        if (relPrefix === '' && name === OPFS_MODES_FILE) continue
        const rel = relPrefix === '' ? name : `${relPrefix}/${name}`
        const absPath = `${root}/${rel}`
        if (handle.kind === 'directory') {
          const mode = this.modes[rel]
          vfs.seedDirectory(absPath, mode === undefined ? {} : { mode })
          directories += 1
          await walk(handle as FileSystemDirectoryHandle, rel)
        } else {
          const sync = await (handle as WorkerFileHandleLike).createSyncAccessHandle()
          try {
            const size = sync.getSize()
            const buf = new Uint8Array(size)
            if (size > 0) sync.read(buf, { at: 0 })
            if (rel === PLATFORM_HOME_PATCH && !keepsBrowserRows(buf)) continue
            const mode = this.modes[rel]
            vfs.seed(absPath, buf, mode === undefined ? {} : { mode })
            files += 1
          } finally {
            sync.close()
          }
        }
      }
    }

    for (const top of ['home', 'workspace'] as const) {
      try {
        const sub = await this.rootDir.getDirectoryHandle(top)
        await walk(sub, top)
      } catch {
        // Directory not yet persisted
      }
    }

    const seededDefaultWorkspace = seedDefaultWorkspaceIfMissing(vfs, root, this)
    if (seededDefaultWorkspace) {
      await this.flush()
    }
    return { files, directories, seededDefaultWorkspace }
  }

  async flush(): Promise<void> {
    await this.queue
    if (this.modesDirty && !this.broken) {
      this.enqueue(() => this.saveModesIfDirty())
      await this.queue
    }
  }

  async clear(): Promise<void> {
    // Stop mirroring further mutations from this Worker so teardown/pagehide cannot resurrect cleared files.
    this.broken = true
    await this.queue
    this.modes = {}
    this.modesDirty = false
    const storageRoot = await navigator.storage.getDirectory()
    try {
      await storageRoot.removeEntry(OPFS_ROOT_DIR, { recursive: true })
    } catch {
      // Ignore if absent
    }
    this.rootDir = await storageRoot.getDirectoryHandle(OPFS_ROOT_DIR, { create: true })
  }
}

class MemoryOnlyMirror implements DurableVfsMirror {
  readonly backend: StorageBackendKind = 'memory'
  readonly sink: VfsMutationSink = { record: () => {}, flush: async () => {} }
  async hydrate(vfs: MemoryVfs, root: string): Promise<{ files: number; directories: number; seededDefaultWorkspace: boolean }> {
    const seededDefaultWorkspace = seedDefaultWorkspaceIfMissing(vfs, root, this)
    return { files: 0, directories: 0, seededDefaultWorkspace }
  }
  async flush(): Promise<void> {}
  async clear(): Promise<void> {}
}

/** Open the best available durable storage backend in this Worker context. */
export async function createDurableMirror(): Promise<DurableVfsMirror> {
  const opfsDir = await probeOpfsSync()
  if (opfsDir !== null) return new OpfsMirror(opfsDir)
  return new MemoryOnlyMirror()
}
