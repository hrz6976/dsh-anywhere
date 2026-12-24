/** ZIP packing for workspace import/export (page side; the Worker only moves raw files). */
import { unzipSync, zipSync } from 'fflate'
import type { WorkspaceFile } from '../shared/protocol.ts'

/** Keep single-folder downloads flat. Multiple roots need distinct names even after extraction on macOS. */
export async function buildWorkspaceZip(
  dirs: readonly string[],
  exportDirectory: (dir: string) => Promise<{ files: readonly WorkspaceFile[] }>,
) {
  if (!dirs.length) throw new Error('No folders to export')
  const entries: Record<string, Uint8Array> = Object.create(null)
  const names = new Set<string>()
  let count = 0
  for (const dir of dirs) {
    const { files } = await exportDirectory(dir)
    let prefix = ''
    if (dirs.length > 1) {
      const base = dir.split('/').filter(Boolean).at(-1)!
      let name = base
      for (let n = 2; names.has(name.normalize().toLowerCase()); n++) name = `${base}-${n}`
      names.add(name.normalize().toLowerCase())
      prefix = name + '/'
      if (!files.length) entries[prefix] = new Uint8Array()
    }
    for (const file of files) entries[prefix + file.path] = file.bytes
    count += files.length
  }
  const bytes = zipSync(entries, { level: 6 }) as Uint8Array<ArrayBuffer>
  return { blob: new Blob([bytes], { type: 'application/zip' }), files: count }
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
