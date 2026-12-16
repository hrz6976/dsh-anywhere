/**
 * Shared guest path resolution, sandbox writable-root enforcement, and `kwcmd` vsock stream I/O
 * helpers used by host-bridged command modules (`ffmpeg`, `office`, etc.).
 */
import type { HostCommandContext } from 'unkernel/web'
import type { Vfs } from '#dsh-runtime/storage/types.ts'
import { isMountPath } from '../mounts.ts'
import { HOST_TMP, USER_HOME, WORKSPACES, volume } from '../opfs-vfs.ts'

const DEFAULT_WRITABLE_PREFIXES = [WORKSPACES, USER_HOME, HOST_TMP]

// kwcmd runs outside bwrap. Only the Host can issue a grant, and a shell
// changing its environment cannot add roots to that grant.
const grants = new Map<string, readonly string[]>()

export function grantCommandWrites(roots: readonly string[] = [...DEFAULT_WRITABLE_PREFIXES, '/mnt']) {
  const id = crypto.randomUUID()
  grants.set(id, roots)
  return { env: { DSH_COMMAND_GRANT: id }, release: () => { grants.delete(id) } }
}

export function commandWriteRoots(env: Readonly<Record<string, string>>): readonly string[] {
  return env.DSH_SANDBOX_MODE === 'read-only' ? [] : grants.get(env.DSH_COMMAND_GRANT) ?? []
}

export type SharedFileIO = Pick<Vfs['promises'], 'stat' | 'readFile' | 'writeFile' | 'mkdir' | 'rename' | 'rm'>

export class OutsideSharedPathError extends Error {
  constructor(readonly path: string) {
    super(`${path} is not on a shared path; copy it under /workspaces/ first`)
  }
}

export function assertSharedPath(path: string): void {
  if (!volume(path) && !isMountPath(path)) throw new OutsideSharedPathError(path)
}

export async function reportOutsideSharedPath(command: string, context: HostCommandContext, error: OutsideSharedPathError): Promise<number> {
  await writeStreamBytes(context.stderr, new TextEncoder().encode(`${command}: ${error.message}\n`))
  return 1
}

export async function statIfExists(fs: SharedFileIO, path: string) {
  try { return await fs.stat(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export async function writeSharedFile(fs: SharedFileIO, path: string, data: Uint8Array, options?: { mode?: number; mkdirp?: boolean }): Promise<void> {
  // Browser writable streams already stage and commit the complete file.
  if (isMountPath(path)) return fs.writeFile(path, data)
  if (options?.mkdirp) await fs.mkdir(parentGuestDir(path), { recursive: true })
  const temp = `${path}.${crypto.randomUUID()}.tmp`
  try {
    await fs.writeFile(temp, data, { flag: 'wx', mode: options?.mode })
    await fs.rename(temp, path)
  } finally {
    await fs.rm(temp, { force: true })
  }
}

export function resolveGuestPath(cwd: string, rawPath: string): string {
  const base = rawPath.startsWith('/') ? rawPath : `${(cwd || '/').replace(/\/+$/, '')}/${rawPath}`
  const parts: string[] = []
  for (const seg of base.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      parts.pop()
      continue
    }
    parts.push(seg)
  }
  return `/${parts.join('/')}`
}

export function parentGuestDir(absPath: string): string {
  const idx = absPath.lastIndexOf('/')
  return idx <= 0 ? '/' : absPath.slice(0, idx)
}

export function extOfPath(absPath: string): string {
  const slash = absPath.lastIndexOf('/')
  const dot = absPath.lastIndexOf('.')
  return dot <= slash ? '' : absPath.slice(dot + 1).toLowerCase()
}

export function stemOfPath(absPath: string): string {
  const base = absPath.slice(absPath.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? base : base.slice(0, dot)
}

export function assertWritableGuestPath(absPath: string, env: Readonly<Record<string, string>>): void {
  assertSharedPath(absPath)
  if (isMountPath(absPath)) {
    if (commandWriteRoots(env).includes('/mnt')) return
    throw new Error(`EROFS: Read-only file system: '${absPath}'`)
  }
  if (env.DSH_SANDBOX_MODE === 'read-only') {
    throw new Error(`EROFS: Read-only file system: '${absPath}'`)
  }
  const allowed: string[] = env.DSH_SANDBOX_ROOTS
    ? env.DSH_SANDBOX_ROOTS.split(':').filter(Boolean)
    : [...DEFAULT_WRITABLE_PREFIXES]
  const ok = allowed.some(root => absPath === root || absPath.startsWith(`${root.replace(/\/+$/, '')}/`))
  if (!ok) {
    throw new Error(`EROFS: Read-only file system: '${absPath}'`)
  }
}

export async function writeStreamBytes(stream: WritableStream<Uint8Array | string>, bytes: Uint8Array): Promise<void> {
  if (bytes.byteLength === 0) return
  const writer = stream.getWriter()
  try {
    const CHUNK = 16384
    for (let off = 0; off < bytes.byteLength; off += CHUNK) {
      await writer.write(bytes.subarray(off, off + CHUNK))
    }
  } finally {
    writer.releaseLock()
  }
}

/**
 * Serialized line writer for streaming progress messages to a guest command's `stderr` without
 * colliding on `WritableStream.getWriter()` locks. Always `await flush()` before writing final
 * `stderr` output or returning from the command handler.
 */
export function createStderrProgressWriter(stream: WritableStream<Uint8Array | string>): {
  readonly write: (line: string) => void
  readonly flush: () => Promise<void>
} {
  const encoder = new TextEncoder()
  let chain: Promise<void> = Promise.resolve()
  return {
    write(line: string) {
      const bytes = encoder.encode(line.endsWith('\n') ? line : `${line}\n`)
      chain = chain.then(() => writeStreamBytes(stream, bytes)).catch(() => {})
    },
    flush() {
      return chain
    },
  }
}

export async function readStdinBytes(ctx: HostCommandContext): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = ctx.stdin.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.byteLength > 0) {
        chunks.push(value.slice())
        total += value.byteLength
      }
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let pos = 0
  for (const c of chunks) {
    merged.set(c, pos)
    pos += c.byteLength
  }
  return merged
}
