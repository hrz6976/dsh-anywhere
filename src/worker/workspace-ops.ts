import { promises as fs } from '#dsh-runtime/node/builtin_modules/implemented/fs.ts'
import { dirname } from '#dsh-runtime/module-system/posix-path.ts'
import type { WorkspaceFile } from '../shared/protocol.ts'
import { DSH_HOME, HOST_TMP, USER_HOME, WORKSPACES, volume, type OpfsVfs } from './opfs-vfs.ts'
import { writeSharedFile } from './vm/guest-paths.ts'

export const DEFAULT_WORKSPACE_DIR = WORKSPACES + '/default'

function persistedDir(path = DEFAULT_WORKSPACE_DIR): string {
  const relative = safeRelativePath(path)
  const target = '/' + relative
  if (!relative || !volume(target)) throw new Error(`dsh-browser: ${path} is not inside ${WORKSPACES}, ${USER_HOME}, or ${HOST_TMP}`)
  return target
}

export function safeRelativePath(path: string): string | null {
  const parts: string[] = []
  for (const segment of path.replace(/\\/g, '/').split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..' || segment.includes('\0')) return null
    parts.push(segment)
  }
  return parts.length === 0 ? null : parts.join('/')
}

export async function seedDefaultWorkspace(store: OpfsVfs): Promise<void> {
  const settings = DSH_HOME + '/storages/workspace.json'
  if (store.existsSync(settings)) return
  await store.promises.mkdir(DEFAULT_WORKSPACE_DIR, { recursive: true })
  await store.promises.writeFile(DEFAULT_WORKSPACE_DIR + '/README.md', [
    '# DeepSeek Harness Browser Workspace',
    '',
    'Files in `/workspaces/default` are stored in your browser and shared with the Linux VM.',
    '',
    '- Add an API key in **Settings → Models** to start chatting with DeepSeek.',
    '- In Files, tap … next to a folder or right-click it to upload files or download it as a ZIP.',
    '',
  ].join('\n'), { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    // Workspace files can survive a missing registry.
    if (error.code !== 'EEXIST') throw error
  })
  await store.promises.mkdir(dirname(settings), { recursive: true })
  const id = '00000000-0000-4000-8000-000000000001'
  const environmentId = '00000000-0000-4000-8000-000000000002'
  const title = /^zh\b/i.test(navigator.language) ? '默认' : 'default'
  const now = new Date().toISOString()
  await store.promises.writeFile(settings, JSON.stringify({
    unit: { name: 'workspace', version: 3 },
    global: { initialized: true, defaultWorkspaceId: id, workspaceIds: [id], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: {
      workspaces: { [id]: { defaultEnvironmentId: environmentId, title, sessionIds: [], createdAt: now, updatedAt: now } },
      environments: { [environmentId]: { resources: [{ kind: 'dir', path: DEFAULT_WORKSPACE_DIR }], createdAt: now, updatedAt: now } },
    },
  }, null, 2) + '\n')
  await store.flush()
}

export function createWorkspaceOps(store: OpfsVfs) {
  return {
    async writeFile({ path, bytes, mode }: { path: string; bytes: Uint8Array; mode?: number }) {
      path = persistedDir(path)
      await writeSharedFile(store.promises, path, bytes, { mode, mkdirp: true })
      await store.flush()
      return { path, size: bytes.byteLength }
    },

    async readFile(path: string): Promise<Uint8Array | null> {
      const target = persistedDir(path)
      try { return await fs.readFile(target) as Uint8Array }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
    },

    async exportDirectory(dir?: string): Promise<WorkspaceFile[]> {
      const files: WorkspaceFile[] = []
      async function walk(path: string, prefix: string): Promise<void> {
        const entries = await fs.readdir(path, { withFileTypes: true })
        for (const entry of entries as import('#dsh-runtime/node/builtin_modules/implemented/fs.ts').Dirent[]) {
          if (entry.isSymbolicLink()) continue
          const full = path + '/' + entry.name
          const relative = prefix + entry.name
          if (entry.isDirectory()) await walk(full, relative + '/')
          else files.push({ path: relative, bytes: await fs.readFile(full) as Uint8Array })
        }
      }
      await walk(persistedDir(dir), '')
      return files
    },

    async importWorkspaceFolder(files: readonly WorkspaceFile[], name: string) {
      const base = !name || name === '.' || name === '..' ? 'workspace' : name.replace(/[/\\\0]/g, '_')
      const taken = new Set<string>(store.readdirSync(WORKSPACES))
      let folder = base
      for (let n = 2; taken.has(folder); n++) folder = `${base}-${n}`
      const root = WORKSPACES + '/' + folder
      store.mkdirSync(root)
      try {
        const { skipped } = await this.importFiles(files, root)
        if (skipped) throw new Error('Invalid workspace ZIP')
        return root
      } catch (error) {
        store.rmSync(root, { recursive: true, force: true })
        throw error
      }
    },

    async importFiles(files: readonly WorkspaceFile[], dir?: string) {
      const root = persistedDir(dir)
      let imported = 0
      for (const file of files) {
        const relative = safeRelativePath(file.path)
        if (relative === null) continue
        if (file.path.endsWith('/')) store.mkdirSync(root + '/' + relative, { recursive: true })
        else await writeSharedFile(store.promises, root + '/' + relative, file.bytes, { mode: 0o644, mkdirp: true })
        imported++
      }
      await store.flush()
      return { imported, skipped: files.length - imported }
    },
  }
}
