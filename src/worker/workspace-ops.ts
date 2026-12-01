/**
 * Workspace file operations served over the dsh-browser control port: single-file read/write
 * (used by tests), and import/export of any persisted directory (default: `/workspaces/default`).
 *
 * Guest-owned roots (`/workspaces/**`, `/dsh/home/attachments/**`, `/tmp/dsh-guest/**`) go
 * directly through `GuestFsClient` (`dsh-fsd`) on Linux ext4 with symlink confinement; host
 * metadata under `/dsh/home/**` stays on `MemoryVfs`.
 */
import type { MemoryVfs } from '#dsh-runtime/index.ts'
import { DEFAULT_ROOT } from '#dsh-runtime/image-layout.ts'
import type { WorkspaceFile } from '../shared/protocol.ts'
import type { DurableVfsMirror } from './opfs-mirror.ts'
import { GUEST_ROOTS, getGuestFsClient, getGuestFsClientIfRunning, syncLinuxVmIfRunning } from './vm/boot.ts'
import { GuestFsError } from './vm/fs-client.ts'
import { isGuestPath } from './vm/node-fs-router.ts'

const HOME = `${DEFAULT_ROOT}/home`
/** The workspace a fresh browser profile starts with (`/workspaces/default`). */
export const DEFAULT_WORKSPACE_DIR = `${GUEST_ROOTS.workspaces}/default`
/** Allowed roots for control-port read/write and ZIP import/export. */
const PERSISTED_ROOTS = [`${GUEST_ROOTS.workspaces}/`, `${HOME}/`]

/** Resolve a user-chosen import/export folder; it must sit inside a persisted root. */
function persistedDir(dir: string | undefined): string {
  const target = dir ?? DEFAULT_WORKSPACE_DIR
  const rel = safeRelativePath(target)
  const normalized = rel === null ? '' : `/${rel}`
  if (!PERSISTED_ROOTS.some(root => normalized.startsWith(root) || `${normalized}/` === root)) {
    throw new Error(`dsh-browser: ${target} is not inside /workspaces or ${HOME}`)
  }
  return normalized
}

/** Normalize an untrusted relative path; returns null when nothing safe remains. */
export function safeRelativePath(path: string): string | null {
  const parts: string[] = []
  for (const segment of path.replace(/\\/g, '/').split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') return null
    parts.push(segment)
  }
  return parts.length === 0 ? null : parts.join('/')
}

function dirname(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx <= 0 ? '/' : path.slice(0, idx)
}

export function createWorkspaceOps(requireVfs: () => MemoryVfs, mirror: DurableVfsMirror) {
  return {
    async writeFile({ path, bytes, mode }: { path: string; bytes: Uint8Array; mode?: number }) {
      if (!PERSISTED_ROOTS.some(root => path.startsWith(root)) || safeRelativePath(path) === null) {
        throw new Error(`dsh-browser: refusing to write outside ${GUEST_ROOTS.workspaces} or ${HOME}: ${path}`)
      }
      if (isGuestPath(path)) {
        const fs = await getGuestFsClient()
        await fs.mkdir(dirname(path), { recursive: true })
        await fs.writeAtomic(path, bytes, { ...(mode === undefined ? {} : { mode }) })
        await syncLinuxVmIfRunning()
        return { path, size: bytes.byteLength }
      }
      const vfs = requireVfs()
      vfs.mkdirSync(dirname(path), { recursive: true })
      vfs.writeFileSync(path, bytes, mode === undefined ? undefined : { mode })
      if (mode !== undefined) vfs.chmodSync(path, mode)
      await mirror.flush()
      return { path, size: bytes.byteLength }
    },

    async readFile(path: string): Promise<Uint8Array | null> {
      if (isGuestPath(path)) {
        const fs = await getGuestFsClient()
        try {
          return (await fs.read(path)).bytes
        } catch (err) {
          if (err instanceof GuestFsError && (err.code === 'ENOENT' || err.code === 'FS_NOT_FOUND')) return null
          throw err
        }
      }
      const vfs = requireVfs()
      return vfs.existsSync(path) ? vfs.readFileSync(path) as Uint8Array : null
    },

    /** Files and bytes this browser persists (host metadata under `/dsh/home` + guest `/workspaces` & attachments when running). */
    async persistedUsage(): Promise<{ files: number; directories: number; bytes: number }> {
      const vfs = requireVfs()
      const usage = { files: 0, directories: 0, bytes: 0 }
      const walkHost = (dir: string): void => {
        if (!vfs.existsSync(dir)) return
        for (const entry of vfs.readdirSync(dir, { withFileTypes: true })) {
          const abs = `${dir}/${entry.name}`
          if (isGuestPath(abs)) continue
          if (entry.isDirectory()) { usage.directories += 1; walkHost(abs) }
          else { usage.files += 1; usage.bytes += Number(vfs.statSync(abs).size) }
        }
      }
      walkHost(HOME)

      const fs = await getGuestFsClientIfRunning()
      if (fs === null) return usage
      const walkGuest = async (dir: string): Promise<void> => {
        let entries
        try {
          entries = await fs.list(dir)
        } catch (err) {
          if (err instanceof GuestFsError && (err.code === 'ENOENT' || err.code === 'FS_NOT_FOUND')) return
          throw err
        }
        for (const entry of entries) {
          if (entry.ltype === 'symlink') continue
          const abs = `${dir}/${entry.name}`
          if (entry.ltype === 'directory') {
            usage.directories += 1
            await walkGuest(abs)
          } else if (entry.ltype === 'file') {
            usage.files += 1
            usage.bytes += entry.stat?.size ?? 0
          }
        }
      }
      await walkGuest(GUEST_ROOTS.workspaces)
      await walkGuest(GUEST_ROOTS.attachments)
      return usage
    },

    async exportDirectory(dir?: string): Promise<WorkspaceFile[]> {
      const root = persistedDir(dir)
      const files: WorkspaceFile[] = []
      if (isGuestPath(root)) {
        const fs = await getGuestFsClient()
        const walkGuest = async (cur: string, prefix: string): Promise<void> => {
          let entries
          try {
            entries = await fs.list(cur)
          } catch (err) {
            if (err instanceof GuestFsError && err.code === 'ENOENT') return
            throw err
          }
          for (const entry of entries) {
            // Never traverse or read symlinks during ZIP export so links cannot escape `root`.
            if (entry.ltype === 'symlink') continue
            const abs = `${cur}/${entry.name}`
            const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
            if (entry.ltype === 'directory') await walkGuest(abs, rel)
            else if (entry.ltype === 'file') {
              const { bytes } = await fs.read(abs)
              files.push({ path: rel, bytes })
            }
          }
        }
        await walkGuest(root, '')
        return files
      }
      const vfs = requireVfs()
      const walkHost = (cur: string, prefix: string): void => {
        if (!vfs.existsSync(cur)) return
        for (const entry of vfs.readdirSync(cur, { withFileTypes: true })) {
          const abs = `${cur}/${entry.name}`
          const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
          if (entry.isDirectory()) walkHost(abs, rel)
          else files.push({ path: rel, bytes: vfs.readFileSync(abs) as Uint8Array })
        }
      }
      walkHost(root, '')
      return files
    },

    async importFiles(files: readonly WorkspaceFile[], dir?: string) {
      const root = persistedDir(dir)
      let imported = 0
      let skipped = 0
      if (isGuestPath(root)) {
        const fs = await getGuestFsClient()
        await fs.mkdir(root, { recursive: true })
        for (const file of files) {
          const rel = safeRelativePath(file.path)
          if (rel === null) { skipped += 1; continue }
          const abs = `${root}/${rel}`
          await fs.mkdir(dirname(abs), { recursive: true })
          await fs.writeAtomic(abs, file.bytes, { mode: 0o644, allowedRoots: [root] })
          imported += 1
        }
        await syncLinuxVmIfRunning()
        return { imported, skipped }
      }
      const vfs = requireVfs()
      for (const file of files) {
        const rel = safeRelativePath(file.path)
        if (rel === null) { skipped += 1; continue }
        const abs = `${root}/${rel}`
        vfs.mkdirSync(dirname(abs), { recursive: true })
        vfs.writeFileSync(abs, file.bytes, { mode: 0o644 })
        imported += 1
      }
      await mirror.flush()
      return { imported, skipped }
    },
  }
}
