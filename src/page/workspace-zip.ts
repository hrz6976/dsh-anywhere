/** ZIP packing for workspace import/export (page side; the Worker only moves raw files). */
import { unzipSync, zipSync } from 'fflate'
import { BACKUP_ENTRY, type WorkspaceFile } from '../shared/protocol.ts'

const MANIFEST = '.dsh-workspaces.json'
export interface WorkspaceGroup {
  title: string
  folders: string[]
}

type ReadFolder = (dir: string) => Promise<{ files: readonly WorkspaceFile[] }>

export function buildWorkspaceArchive(groups: WorkspaceGroup[], read: ReadFolder) {
  const folders = [...new Set(groups.flatMap(group => group.folders))]
  return buildWorkspaceZip(folders, read, groups)
}

/** Keep single-folder downloads flat. Multiple roots need distinct names even after extraction on macOS. */
export async function buildWorkspaceZip(dirs: readonly string[], exportDirectory: ReadFolder, groups?: WorkspaceGroup[]) {
  if (!dirs.length) throw new Error('No folders to export')
  const entries: Record<string, Uint8Array> = Object.create(null)
  const names = new Set<string>([MANIFEST])
  const roots = new Map<string, string>()
  let count = 0
  for (const dir of dirs) {
    const { files } = await exportDirectory(dir)
    let prefix = ''
    if (dirs.length > 1 || groups) {
      const base = dir.split('/').filter(Boolean).at(-1)!
      let name = base
      for (let n = 2; names.has(name.normalize().toLowerCase()); n++) name = `${base}-${n}`
      names.add(name.normalize().toLowerCase())
      roots.set(dir, name)
      prefix = name + '/'
      if (!files.length) entries[prefix] = new Uint8Array()
    }
    for (const file of files) entries[prefix + file.path] = file.bytes
    count += files.length
  }
  if (groups) {
    const manifest = groups.map(({ title, folders }) => ({ title, folders: folders.map(dir => roots.get(dir)) }))
    entries[MANIFEST] = new TextEncoder().encode(JSON.stringify(manifest))
  }
  const bytes = zipSync(entries, { level: 6 }) as Uint8Array<ArrayBuffer>
  return { blob: new Blob([bytes], { type: 'application/zip' }), files: count }
}

/** Only top-level folders in this archive can be registered. Never accept host paths from a manifest. */
export async function readWorkspaceArchive(zip: File) {
  const name = zip.name.replace(/\.zip$/i, '').trim()
  const entries = unzipSync(new Uint8Array(await zip.arrayBuffer()))
  const manifest = entries[MANIFEST]
  delete entries[MANIFEST]
  const files: WorkspaceFile[] = []
  const folders = new Set<string>()
  let flat = false
  for (const [key, bytes] of Object.entries(entries)) {
    const path = key.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')
    if (!path || path.startsWith('__MACOSX/')) continue
    const parts = path.replace(/\/$/, '').split('/')
    if (parts.some(s => !s || s === '.' || s === '..' || s.includes('\0'))) throw new Error('Invalid ZIP path')
    if (path.includes('/')) folders.add(parts[0])
    else flat = true
    files.push({ path, bytes })
  }
  const roots = flat ? [] : Array.from(folders)
  let groups: WorkspaceGroup[] | undefined
  if (manifest) {
    const value = JSON.parse(new TextDecoder().decode(manifest))
    if (flat || !Array.isArray(value) || !value.length || value.some(group =>
      typeof group?.title !== 'string' || !group.title.trim() || !Array.isArray(group.folders) || !group.folders.length ||
      group.folders.some((dir: string) => !folders.has(dir)) || new Set(group.folders).size !== group.folders.length
    ) || new Set(value.flatMap(group => group.folders)).size !== roots.length) throw new Error('Invalid workspace ZIP')
    groups = value
  }
  return { name, files, roots, groups, backup: files.length === 1 && files[0].path === BACKUP_ENTRY }
}

export function extractZipEntries(zipBytes: Uint8Array): WorkspaceFile[] {
  return Object.entries(unzipSync(zipBytes))
    .filter(([name]) => !name.endsWith('/') && !name.startsWith('__MACOSX/'))
    .map(([path, bytes]) => ({ path, bytes }))
}

/** Expand picked files: `.zip` archives are unpacked, other files keep their (relative) names. */
export async function filesToWorkspaceEntries(files: readonly File[]): Promise<WorkspaceFile[]> {
  const out: WorkspaceFile[] = []
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer())
    if (file.name.toLowerCase().endsWith('.zip')) out.push(...extractZipEntries(bytes))
    else out.push({ path: file.webkitRelativePath || file.name, bytes })
  }
  return out
}
