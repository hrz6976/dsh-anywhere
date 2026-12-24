/** A DSH backup is a ZIP with one authenticated, encrypted payload, including all filenames. */
import { unzipSync, zipSync } from 'fflate'
import { dirname } from '#dsh-runtime/module-system/posix-path.ts'
import { BACKUP_ENTRY } from '../shared/protocol.ts'
import { DSH_HOME, USER_HOME, WORKSPACES, vfsPath, volume, type OpfsVfs, type SavedNode } from './opfs-vfs.ts'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const saltBytes = 16
const headerBytes = saltBytes + 12

async function deriveKey(password: string, salt: Uint8Array<ArrayBuffer>) {
  const raw = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', iterations: 600_000, salt }, raw,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  )
}

export async function createBackup(disk: OpfsVfs, password: string): Promise<Blob> {
  if (password.length < 12) throw new Error('Use at least 12 characters for the backup password.')
  const { nodes, files } = await disk.exportSnapshot()
  files['manifest.json'] = encoder.encode(JSON.stringify(nodes))
  const header = crypto.getRandomValues(new Uint8Array(headerBytes))
  const key = await deriveKey(password, header.subarray(0, saltBytes))
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: header.subarray(saltBytes) }, key, zipSync(files) as Uint8Array<ArrayBuffer>,
  )
  const payload = new Uint8Array(headerBytes + encrypted.byteLength)
  payload.set(header)
  payload.set(new Uint8Array(encrypted), headerBytes)
  const zip = zipSync({ [BACKUP_ENTRY]: payload }, { level: 0 }) as Uint8Array<ArrayBuffer>
  return new Blob([zip], { type: 'application/zip' })
}

function invalid(): never { throw new Error('Invalid DSH backup') }

/** Check the complete directory tree before writing any files into the receiving profile. */
function readManifest(files: Record<string, Uint8Array>): SavedNode[] {
  const nodes: SavedNode[] = JSON.parse(decoder.decode(files['manifest.json']))
  if (!Array.isArray(nodes)) invalid()
  const paths = new Map<string, SavedNode>()
  const inodes = new Set<number>()
  for (const node of nodes) {
    if (!Number.isSafeInteger(node.ino) || node.ino < 1 || inodes.has(node.ino) ||
      !Number.isInteger(node.mode) || !Number.isFinite(node.time) ||
      (node.atime !== undefined && !Number.isFinite(node.atime)) ||
      !Array.isArray(node.paths) || !node.paths.length) invalid()
    inodes.add(node.ino)
    if (node.size !== undefined) {
      if (node.target !== undefined || files[node.ino]?.length !== node.size) invalid()
    } else if (node.paths.length !== 1 ||
      (node.target !== undefined && (typeof node.target !== 'string' || !node.target || node.target.includes('\0')))) invalid()
    for (const path of node.paths) {
      if (typeof path !== 'string' || path !== vfsPath(path) || paths.has(path) ||
        (path !== '/' && volume(path) !== USER_HOME && volume(path) !== WORKSPACES)) invalid()
      paths.set(path, node)
    }
  }
  const directory = (path: string) => {
    const node = paths.get(path)
    return node && node.target === undefined && node.size === undefined
  }
  if (!directory('/') || !directory(WORKSPACES) || !directory(DSH_HOME)) invalid()
  for (const path of paths.keys()) if (path !== '/' && !directory(dirname(path))) invalid()
  const registry = paths.get(DSH_HOME + '/storages/workspace.json')
  if (!registry?.size || JSON.parse(decoder.decode(files[registry.ino])).unit?.name !== 'workspace') invalid()
  return nodes
}

export async function restoreBackup(disk: OpfsVfs, archive: Blob, password: string): Promise<void> {
  const entries = unzipSync(new Uint8Array(await archive.arrayBuffer()), {
    filter: file => file.name === BACKUP_ENTRY && file.compression === 0 && file.size === file.originalSize,
  })
  const payload = entries[BACKUP_ENTRY] as Uint8Array<ArrayBuffer>
  if (!payload || payload.length < headerBytes + 16) invalid()
  const key = await deriveKey(password, payload.subarray(0, saltBytes))
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: payload.subarray(saltBytes, headerBytes) }, key, payload.subarray(headerBytes),
  ).catch(() => { throw new Error('Incorrect password or damaged backup') })
  const files = unzipSync(new Uint8Array(decrypted))
  await disk.replaceSnapshot(readManifest(files), files)
}
