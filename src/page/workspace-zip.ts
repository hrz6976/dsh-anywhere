/** ZIP packing for workspace import/export (page side; the Worker only moves raw files). */
import { unzipSync, zipSync } from '../../../deepseek-harness/node_modules/fflate/esm/browser.js'
import type { WorkspaceFile } from '../shared/protocol.ts'

export function buildWorkspaceZip(files: readonly WorkspaceFile[]): Uint8Array {
  return zipSync(Object.fromEntries(files.map(file => [file.path, file.bytes])), { level: 6 })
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
