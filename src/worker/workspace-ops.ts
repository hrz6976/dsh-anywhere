/**
 * Workspace file operations served over the dsh-browser control port: single-file read/write
 * (used by tests), and import/export of any folder under `~` (default: `~/workspaces/default`).
 */
import type { MemoryVfs } from '../../../deepseek-harness/packages/experimental/webworker-runtime/src/index.ts'
import { DEFAULT_ROOT } from '../../../deepseek-harness/packages/experimental/webworker-runtime/src/image-layout.ts'
import type { WorkspaceFile } from '../shared/protocol.ts'
import type { DurableVfsMirror } from './opfs-mirror.ts'

const HOME = `${DEFAULT_ROOT}/home`
/** The workspace a fresh browser profile starts with (`~/workspaces/default`). */
export const DEFAULT_WORKSPACE_DIR = `${HOME}/workspaces/default`
/** Persisted roots: `~` and the image-era `/dsh/workspace` (kept so existing data is not dropped). */
const PERSISTED_ROOTS = [`${HOME}/`, `${DEFAULT_ROOT}/workspace/`]

/** Resolve a user-chosen import/export folder; it must sit inside a persisted root. */
function persistedDir(dir: string | undefined): string {
  const target = dir ?? DEFAULT_WORKSPACE_DIR
  const rel = safeRelativePath(target)
  const normalized = rel === null ? '' : `/${rel}`
  if (!PERSISTED_ROOTS.some(root => normalized.startsWith(root) || `${normalized}/` === root)) {
    throw new Error(`dsh-browser: ${target} is not inside ~ (browser storage)`)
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
  return path.slice(0, path.lastIndexOf('/'))
}

export function createWorkspaceOps(requireVfs: () => MemoryVfs, mirror: DurableVfsMirror) {
  return {
    async writeFile({ path, bytes, mode }: { path: string; bytes: Uint8Array; mode?: number }) {
      if (!PERSISTED_ROOTS.some(root => path.startsWith(root)) || safeRelativePath(path) === null) {
        throw new Error(`dsh-browser: refusing to write outside ${DEFAULT_ROOT}/{home,workspace}: ${path}`)
      }
      const vfs = requireVfs()
      vfs.mkdirSync(dirname(path), { recursive: true })
      vfs.writeFileSync(path, bytes, mode === undefined ? undefined : { mode })
      if (mode !== undefined) vfs.chmodSync(path, mode)
      await mirror.flush()
      return { path, size: bytes.byteLength }
    },

    readFile(path: string): Uint8Array | null {
      const vfs = requireVfs()
      return vfs.existsSync(path) ? vfs.readFileSync(path) as Uint8Array : null
    },

    /** Files and bytes this browser persists (`home` + `workspace`), excluding the packed app image. */
    persistedUsage(): { files: number; directories: number; bytes: number } {
      const vfs = requireVfs()
      const usage = { files: 0, directories: 0, bytes: 0 }
      const walk = (dir: string): void => {
        if (!vfs.existsSync(dir)) return
        for (const entry of vfs.readdirSync(dir, { withFileTypes: true })) {
          const abs = `${dir}/${entry.name}`
          if (entry.isDirectory()) { usage.directories += 1; walk(abs) }
          else { usage.files += 1; usage.bytes += Number(vfs.statSync(abs).size) }
        }
      }
      walk(HOME)
      walk(`${DEFAULT_ROOT}/workspace`)
      return usage
    },

    exportDirectory(dir?: string): WorkspaceFile[] {
      const root = persistedDir(dir)
      const vfs = requireVfs()
      const files: WorkspaceFile[] = []
      const walk = (dir: string, prefix: string): void => {
        if (!vfs.existsSync(dir)) return
        for (const entry of vfs.readdirSync(dir, { withFileTypes: true })) {
          const abs = `${dir}/${entry.name}`
          const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
          if (entry.isDirectory()) walk(abs, rel)
          else files.push({ path: rel, bytes: vfs.readFileSync(abs) as Uint8Array })
        }
      }
      walk(root, '')
      return files
    },

    async importFiles(files: readonly WorkspaceFile[], dir?: string) {
      const root = persistedDir(dir)
      const vfs = requireVfs()
      let imported = 0
      let skipped = 0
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
