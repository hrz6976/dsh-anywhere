/**
 * `LinuxFileSystem` (`ctx.fs`): Cordis FileSystem provider backed by `dsh-fsd` over vsock.
 *
 * Replaces `@deepseek-ai/dsh-fs-sandbox`:
 * - Enforces `read-only` / `workspace-write` / `danger-full-access` directly inside `dsh-fsd`
 *   using Linux `openat2(RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS)` — zero sync host `realpathSync`.
 * - Reuses upstream `@deepseek-ai/dsh-fs-patch` (`applyHunks`) on the host for patch/edit semantics.
 * - Single-RPC `listDir()` returning sorted entries with full `version` + `size` metadata.
 * - Single-directory `watch()` backed by Linux `inotify` pushed over vsock.
 */
import { basename, dirname, isAbsolute, relative, resolve as pathResolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { FileSystem, FsError } from '@deepseek-ai/dsh-fs'
import type {
  FsDeleteOutcome,
  FsDirEntry,
  FsEditOutcome,
  FsEditRequest,
  FsErrorCode,
  FsInfo,
  FsMoveOutcome,
  FsPathInfo,
  FsTarget,
  FsTargetKey,
  FsVersion,
  FsWriteBytesOutcome,
  FsWriteIntent,
  FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import { applyHunks } from '@deepseek-ai/dsh-fs-patch'
import type { PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import z from '@deepseek-ai/schemastery'
import { GUEST_ROOTS, GuestFsError, getGuestFsClient } from '@dsh-browser/vm-bridge'
import type { GuestStat } from '@dsh-browser/vm-bridge'

export interface LinuxFsConfig {
  cwd?: string
  diffBasisMaxBytes?: number
}

const DEFAULT_DIFF_BASIS_MAX_BYTES = 10 * 1024 * 1024
const BINARY_SAMPLE_BYTES = 8192
const GUEST_HOME = '/data/home'
const utf8Fatal = new TextDecoder('utf-8', { fatal: true })
const utf8Encoder = new TextEncoder()

function asTargetKey(value: string): FsTargetKey {
  return value as FsTargetKey
}

function asVersion(value: string): FsVersion {
  return value as FsVersion
}

function expandHome(raw: string): string {
  if (raw === '~') return GUEST_HOME
  if (raw.startsWith('~/')) return `${GUEST_HOME}${raw.slice(1)}`
  return raw
}

function throwIfAborted(signal: AbortSignal | undefined, verb: string): void {
  if (signal?.aborted) throw new FsError(`${verb} aborted`, 'FS_ABORTED')
}

function normalizeLineEndings(text: string): { content: string; crlf: boolean } {
  const crlf = text.includes('\r\n')
  return { content: crlf ? text.replace(/\r\n/g, '\n') : text, crlf }
}

function restoreLineEndings(text: string, crlf: boolean): string {
  return crlf ? text.replace(/\n/g, '\r\n') : text
}

function decodeTextStrict(bytes: Uint8Array, displayPath: string): string {
  const limit = Math.min(bytes.byteLength, BINARY_SAMPLE_BYTES)
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) {
      throw new FsError(`cannot read "${displayPath}": binary file (contains NUL byte)`, 'FS_NOT_TEXT')
    }
  }
  try {
    return utf8Fatal.decode(bytes)
  } catch {
    throw new FsError(`cannot read "${displayPath}": file is not valid UTF-8 text`, 'FS_NOT_TEXT')
  }
}

function mapGuestError(error: unknown, verb: string, displayPath: string): FsError {
  if (error instanceof FsError) return error
  if (error instanceof GuestFsError) {
    const map: Record<string, FsErrorCode> = {
      FS_SANDBOX_DENIED: 'FS_SANDBOX_DENIED',
      FS_STALE_VERSION: 'FS_STALE_VERSION',
      FS_ALREADY_EXISTS: 'FS_ALREADY_EXISTS',
      FS_TOO_LARGE: 'FS_TOO_LARGE',
      ENOENT: 'FS_NOT_FOUND',
      ENOTDIR: 'FS_NOT_FOUND',
      EACCES: 'FS_PERMISSION_DENIED',
      EPERM: 'FS_PERMISSION_DENIED',
      EISDIR: 'FS_NOT_REGULAR_FILE',
      EEXIST: 'FS_ALREADY_EXISTS',
    }
    const code: FsErrorCode = map[error.code] ?? 'FS_IO_ERROR'
    return new FsError(`cannot ${verb} "${displayPath}": ${error.message}`, code)
  }
  return new FsError(`cannot ${verb} "${displayPath}": ${error instanceof Error ? error.message : String(error)}`, 'FS_IO_ERROR')
}

function applyLiteralEdit(
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  displayPath: string,
): string {
  if (oldString.length === 0) {
    throw new FsError(`cannot edit "${displayPath}": old_string must not be empty`, 'FS_EDIT_NOT_FOUND')
  }
  const first = content.indexOf(oldString)
  if (first === -1) {
    throw new FsError(`cannot edit "${displayPath}": old_string not found`, 'FS_EDIT_NOT_FOUND')
  }
  if (!replaceAll && content.indexOf(oldString, first + oldString.length) !== -1) {
    throw new FsError(`cannot edit "${displayPath}": old_string appears multiple times (pass replace_all: true or more context)`, 'FS_AMBIGUOUS_EDIT')
  }
  if (replaceAll) return content.split(oldString).join(newString)
  return `${content.slice(0, first)}${newString}${content.slice(first + oldString.length)}`
}

function toFsInfo(st: GuestStat): FsInfo {
  return {
    version: asVersion(st.version),
    type: st.type === 'symlink' ? 'other' : st.type,
    size: st.size,
  }
}

export class LinuxFileSystem extends FileSystem {
  static override inject = ['sandboxPolicy']
  static Config: z<LinuxFsConfig> = z.object({
    cwd: z.string().default(`${GUEST_ROOTS.workspaces}/default`),
    diffBasisMaxBytes: z.number().default(DEFAULT_DIFF_BASIS_MAX_BYTES),
  })

  private readonly cwd: string
  private readonly diffBasisMaxBytes: number
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(ctx: Context, config: LinuxFsConfig = {}) {
    super(ctx)
    this.cwd = config.cwd ?? `${GUEST_ROOTS.workspaces}/default`
    this.diffBasisMaxBytes = config.diffBasisMaxBytes ?? DEFAULT_DIFF_BASIS_MAX_BYTES
  }

  override get sandboxMode(): SandboxMode | undefined {
    return this.ctx.sandboxPolicy?.defaultMode
  }

  private withLock<T>(targetKey: string, op: () => Promise<T>): Promise<T> {
    return this.withLocks([targetKey], op)
  }

  private withLocks<T>(keys: string[], op: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(keys)].sort()
    const acquire = async (index: number): Promise<T> => {
      const key = ordered[index]
      if (key === undefined) return await op()
      const prior = this.locks.get(key) ?? Promise.resolve()
      const run = prior.then(() => acquire(index + 1))
      const tail = run.then(() => undefined, () => undefined)
      this.locks.set(key, tail)
      try {
        return await run
      } finally {
        if (this.locks.get(key) === tail) this.locks.delete(key)
      }
    }
    return acquire(0)
  }

  private allowedRootsFor(sandboxPolicy?: SandboxExecutionPolicy): readonly string[] | undefined {
    const policy = sandboxPolicy ?? this.ctx.sandboxPolicy?.resolve()
    if (policy === undefined || policy.mode === 'danger-full-access') return undefined
    if (policy.mode === 'read-only') return []
    const roots = new Set<string>([
      policy.workspaceRoot,
      ...(policy.additionalWritableRoots ?? []),
      '/tmp',
      GUEST_ROOTS.tmp,
    ])
    return [...roots]
  }

  override async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    throwIfAborted(opts?.signal, 'resolve')
    const baseCwd = opts?.cwd ?? this.cwd
    const expanded = expandHome(path)
    const displayPath = isAbsolute(expanded) ? pathResolve(expanded) : pathResolve(baseCwd, expanded)
    const client = await getGuestFsClient()
    const res = await client.resolve(expanded, baseCwd).catch(e => { throw mapGuestError(e, 'resolve', displayPath) })
    throwIfAborted(opts?.signal, 'resolve')
    return { targetKey: asTargetKey(res.targetKey), displayPath }
  }

  override processPath(target: FsTarget): string {
    return String(target.targetKey)
  }

  override processPathFromHostPath(hostPath: string): string | undefined {
    return isAbsolute(hostPath) ? pathResolve(hostPath) : undefined
  }

  override fileUrl(target: FsTarget): string {
    return pathToFileURL(this.processPath(target)).href
  }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    const rel = relative(this.processPath(parent), this.processPath(child))
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  }

  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    throwIfAborted(signal, 'stat')
    const client = await getGuestFsClient()
    const st = await client.stat(String(target.targetKey)).catch(e => { throw mapGuestError(e, 'stat', target.displayPath) })
    throwIfAborted(signal, 'stat')
    return st === null ? undefined : toFsInfo(st)
  }

  override async lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    throwIfAborted(signal, 'lstat')
    if (path.trim().length === 0) throw new FsError('file_path must be a non-empty string', 'FS_NOT_FOUND')
    const baseCwd = opts?.cwd ?? this.cwd
    const expanded = expandHome(path)
    const abs = isAbsolute(expanded) ? pathResolve(expanded) : pathResolve(baseCwd, expanded)
    const client = await getGuestFsClient()
    const st = await client.lstat(abs).catch(e => { throw mapGuestError(e, 'lstat', abs) })
    throwIfAborted(signal, 'lstat')
    if (st === null) return undefined
    return { version: asVersion(st.version), type: st.type, size: st.size }
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    throwIfAborted(signal, 'read')
    const client = await getGuestFsClient()
    const { bytes } = await client.read(String(target.targetKey)).catch(e => { throw mapGuestError(e, 'read', target.displayPath) })
    throwIfAborted(signal, 'read')
    return decodeTextStrict(bytes, target.displayPath)
  }

  override async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    const text = await this.readText(target, signal)
    return (async function* () {
      if (text.length > 0) yield text
    })()
  }

  override async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    throwIfAborted(signal, 'read')
    const client = await getGuestFsClient()
    const { bytes } = await client.read(String(target.targetKey), { maxBytes }).catch(e => { throw mapGuestError(e, 'read', target.displayPath) })
    throwIfAborted(signal, 'read')
    return bytes
  }

  override async readByteRange(target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array> {
    throwIfAborted(signal, 'read')
    const client = await getGuestFsClient()
    const { bytes } = await client.read(String(target.targetKey), range).catch(e => { throw mapGuestError(e, 'read', target.displayPath) })
    throwIfAborted(signal, 'read')
    return bytes
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    throwIfAborted(signal, 'list')
    const dirPath = String(target.targetKey)
    const client = await getGuestFsClient()
    const entries = await client.list(dirPath).catch(e => { throw mapGuestError(e, 'list', target.displayPath) })
    throwIfAborted(signal, 'list')
    return entries.map(entry => ({
      name: entry.name,
      type: entry.stat?.type === 'directory' ? 'directory' : entry.stat?.type === 'file' ? 'file' : 'other',
      target: {
        targetKey: asTargetKey(entry.targetKey),
        displayPath: pathResolve(target.displayPath, entry.name),
      },
      ...(entry.stat?.version !== undefined ? { version: asVersion(entry.stat.version) } : {}),
      ...(entry.stat?.size !== undefined ? { size: entry.stat.size } : {}),
    }))
  }

  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    return await this.withLock(String(target.targetKey), async () => {
      throwIfAborted(signal, 'write')
      const allowedRoots = this.allowedRootsFor(sandboxPolicy)
      if (allowedRoots !== undefined && allowedRoots.length === 0) {
        throw new FsError(`cannot write "${target.displayPath}": blocked under read-only sandbox`, 'FS_SANDBOX_DENIED')
      }
      const client = await getGuestFsClient()
      const existing = await client.stat(String(target.targetKey)).catch(() => null)
      if (existing !== null && existing.type !== 'file') {
        throw new FsError(`cannot write "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      const bytes = utf8Encoder.encode(content)
      let before: string | null = null
      if (existing !== null && existing.size < this.diffBasisMaxBytes && bytes.byteLength < this.diffBasisMaxBytes) {
        try {
          const prev = await client.read(String(target.targetKey), { maxBytes: this.diffBasisMaxBytes })
          before = normalizeLineEndings(decodeTextStrict(prev.bytes, target.displayPath)).content
        } catch {
          before = null
        }
      }
      const written = await client.writeAtomic(String(target.targetKey), bytes, {
        mode: existing !== null ? (existing.mode & 0o777) : 0o644,
        mkdirp: true,
        ...(expected?.kind === 'createIfAbsent' ? { expectedKind: 'createIfAbsent' as const } : {}),
        ...(expected?.kind === 'replaceIfVersion' ? { expectedKind: 'replaceIfVersion' as const, expectedVersion: String(expected.version) } : {}),
        ...(allowedRoots !== undefined ? { allowedRoots } : {}),
      }).catch(e => { throw mapGuestError(e, 'write', target.displayPath) })

      return {
        operation: written.operation,
        version: asVersion(written.stat.version),
        before,
        after: normalizeLineEndings(content).content,
      }
    })
  }

  override async writeBytes(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteBytesOutcome> {
    return await this.withLock(String(target.targetKey), async () => {
      throwIfAborted(signal, 'write')
      const allowedRoots = this.allowedRootsFor(sandboxPolicy)
      if (allowedRoots !== undefined && allowedRoots.length === 0) {
        throw new FsError(`cannot write "${target.displayPath}": blocked under read-only sandbox`, 'FS_SANDBOX_DENIED')
      }
      const client = await getGuestFsClient()
      const existing = await client.stat(String(target.targetKey)).catch(() => null)
      if (existing !== null && existing.type !== 'file') {
        throw new FsError(`cannot write "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      const written = await client.writeAtomic(String(target.targetKey), data, {
        mode: existing !== null ? (existing.mode & 0o777) : 0o644,
        mkdirp: true,
        ...(expected?.kind === 'createIfAbsent' ? { expectedKind: 'createIfAbsent' as const } : {}),
        ...(expected?.kind === 'replaceIfVersion' ? { expectedKind: 'replaceIfVersion' as const, expectedVersion: String(expected.version) } : {}),
        ...(allowedRoots !== undefined ? { allowedRoots } : {}),
      }).catch(e => { throw mapGuestError(e, 'write', target.displayPath) })
      return { operation: written.operation, version: asVersion(written.stat.version) }
    })
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    return await this.withLock(String(target.targetKey), async () => {
      throwIfAborted(signal, 'edit')
      const allowedRoots = this.allowedRootsFor(sandboxPolicy)
      if (allowedRoots !== undefined && allowedRoots.length === 0) {
        throw new FsError(`cannot edit "${target.displayPath}": blocked under read-only sandbox`, 'FS_SANDBOX_DENIED')
      }
      const client = await getGuestFsClient()
      const existing = await client.stat(String(target.targetKey)).catch(e => { throw mapGuestError(e, 'edit', target.displayPath) })
      if (existing === null) throw new FsError(`cannot edit "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      if (existing.type !== 'file') throw new FsError(`cannot edit "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      if (expected !== undefined && existing.version !== String(expected.version)) {
        throw new FsError(`cannot edit "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      const { bytes } = await client.read(String(target.targetKey)).catch(e => { throw mapGuestError(e, 'edit', target.displayPath) })
      const raw = decodeTextStrict(bytes, target.displayPath)
      const { content: before, crlf } = normalizeLineEndings(raw)
      const after = applyLiteralEdit(before, edit.oldString, edit.newString, edit.replaceAll, target.displayPath)
      const encoded = utf8Encoder.encode(restoreLineEndings(after, crlf))
      const written = await client.writeAtomic(String(target.targetKey), encoded, {
        mode: existing.mode & 0o777,
        mkdirp: false,
        expectedKind: 'replaceIfVersion',
        expectedVersion: existing.version,
        ...(allowedRoots !== undefined ? { allowedRoots } : {}),
      }).catch(e => { throw mapGuestError(e, 'edit', target.displayPath) })
      return { version: asVersion(written.stat.version), before, after }
    })
  }

  override async patchText(
    target: FsTarget,
    hunks: readonly PatchHunk[],
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    return await this.withLock(String(target.targetKey), async () => {
      throwIfAborted(signal, 'patch')
      const allowedRoots = this.allowedRootsFor(sandboxPolicy)
      if (allowedRoots !== undefined && allowedRoots.length === 0) {
        throw new FsError(`cannot patch "${target.displayPath}": blocked under read-only sandbox`, 'FS_SANDBOX_DENIED')
      }
      const client = await getGuestFsClient()
      const existing = await client.stat(String(target.targetKey)).catch(e => { throw mapGuestError(e, 'patch', target.displayPath) })
      if (existing === null) throw new FsError(`cannot patch "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      if (existing.type !== 'file') throw new FsError(`cannot patch "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      if (expected !== undefined && existing.version !== String(expected.version)) {
        throw new FsError(`cannot patch "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      const { bytes } = await client.read(String(target.targetKey)).catch(e => { throw mapGuestError(e, 'patch', target.displayPath) })
      const raw = decodeTextStrict(bytes, target.displayPath)
      const { content: before, crlf } = normalizeLineEndings(raw)
      const applied = applyHunks(before, hunks)
      if (!applied.ok) {
        throw new FsError(`cannot patch "${target.displayPath}": ${applied.failure.reason}`, 'FS_PATCH_MISMATCH')
      }
      const encoded = utf8Encoder.encode(restoreLineEndings(applied.after, crlf))
      const written = await client.writeAtomic(String(target.targetKey), encoded, {
        mode: existing.mode & 0o777,
        mkdirp: false,
        expectedKind: 'replaceIfVersion',
        expectedVersion: existing.version,
        ...(allowedRoots !== undefined ? { allowedRoots } : {}),
      }).catch(e => { throw mapGuestError(e, 'patch', target.displayPath) })
      return { version: asVersion(written.stat.version), before, after: applied.after }
    })
  }

  override async deleteFile(
    target: FsTarget,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsDeleteOutcome> {
    return await this.withLock(String(target.targetKey), async () => {
      throwIfAborted(signal, 'delete')
      const allowedRoots = this.allowedRootsFor(sandboxPolicy)
      if (allowedRoots !== undefined && allowedRoots.length === 0) {
        throw new FsError(`cannot delete "${target.displayPath}": blocked under read-only sandbox`, 'FS_SANDBOX_DENIED')
      }
      const client = await getGuestFsClient()
      const existing = await client.stat(String(target.targetKey)).catch(e => { throw mapGuestError(e, 'delete', target.displayPath) })
      if (existing === null) throw new FsError(`cannot delete "${target.displayPath}": file not found`, 'FS_NOT_FOUND')
      if (existing.type !== 'file') throw new FsError(`cannot delete "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      if (expected !== undefined && existing.version !== String(expected.version)) {
        throw new FsError(`cannot delete "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      let before: string | null = null
      if (existing.size < this.diffBasisMaxBytes) {
        try {
          const prev = await client.read(String(target.targetKey), { maxBytes: this.diffBasisMaxBytes })
          before = normalizeLineEndings(decodeTextStrict(prev.bytes, target.displayPath)).content
        } catch {
          before = null
        }
      }
      await client.unlink(String(target.targetKey), {
        expectedVersion: existing.version,
        ...(allowedRoots !== undefined ? { allowedRoots } : {}),
      }).catch(e => { throw mapGuestError(e, 'delete', target.displayPath) })
      return { before }
    })
  }

  override async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: { hunks?: readonly PatchHunk[]; expectedSource?: { version: FsVersion }; expectedDestination?: FsWriteIntent },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsMoveOutcome> {
    if (source.targetKey === destination.targetKey) {
      throw new FsError(`cannot move "${source.displayPath}" onto itself`, 'FS_SAME_TARGET')
    }
    return await this.withLocks([String(source.targetKey), String(destination.targetKey)], async () => {
      throwIfAborted(signal, 'move')
      const allowedRoots = this.allowedRootsFor(sandboxPolicy)
      if (allowedRoots !== undefined && allowedRoots.length === 0) {
        throw new FsError(`cannot move "${source.displayPath}": blocked under read-only sandbox`, 'FS_SANDBOX_DENIED')
      }
      const client = await getGuestFsClient()
      const srcStat = await client.stat(String(source.targetKey)).catch(e => { throw mapGuestError(e, 'move', source.displayPath) })
      if (srcStat === null) throw new FsError(`cannot move "${source.displayPath}": file not found`, 'FS_NOT_FOUND')
      if (srcStat.type !== 'file') throw new FsError(`cannot move "${source.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      if (options.expectedSource !== undefined && srcStat.version !== String(options.expectedSource.version)) {
        throw new FsError(`cannot move "${source.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      const { bytes: srcBytes } = await client.read(String(source.targetKey)).catch(e => { throw mapGuestError(e, 'move', source.displayPath) })
      const rawSrc = decodeTextStrict(srcBytes, source.displayPath)
      const { content: sourceBefore, crlf } = normalizeLineEndings(rawSrc)
      let destText = sourceBefore
      if (options.hunks !== undefined && options.hunks.length > 0) {
        const applied = applyHunks(sourceBefore, options.hunks)
        if (!applied.ok) throw new FsError(`cannot patch "${source.displayPath}" during move: ${applied.failure.reason}`, 'FS_PATCH_MISMATCH')
        destText = applied.after
      }
      const dstPrevStat = await client.stat(String(destination.targetKey)).catch(() => null)
      let dstBefore: string | null = null
      if (dstPrevStat !== null && dstPrevStat.type === 'file' && dstPrevStat.size < this.diffBasisMaxBytes) {
        try {
          const prev = await client.read(String(destination.targetKey), { maxBytes: this.diffBasisMaxBytes })
          dstBefore = normalizeLineEndings(decodeTextStrict(prev.bytes, destination.displayPath)).content
        } catch {
          dstBefore = null
        }
      }
      const destBytes = utf8Encoder.encode(restoreLineEndings(destText, crlf))
      const written = await client.writeAtomic(String(destination.targetKey), destBytes, {
        mode: srcStat.mode & 0o777,
        mkdirp: true,
        ...(options.expectedDestination?.kind === 'createIfAbsent' ? { expectedKind: 'createIfAbsent' as const } : {}),
        ...(options.expectedDestination?.kind === 'replaceIfVersion'
          ? { expectedKind: 'replaceIfVersion' as const, expectedVersion: String(options.expectedDestination.version) }
          : {}),
        ...(allowedRoots !== undefined ? { allowedRoots } : {}),
      }).catch(e => { throw mapGuestError(e, 'move', destination.displayPath) })

      const destinationOutcome: FsWriteOutcome = {
        operation: written.operation,
        version: asVersion(written.stat.version),
        before: dstBefore,
        after: destText,
      }
      try {
        await client.unlink(String(source.targetKey), {
          expectedVersion: srcStat.version,
          ...(allowedRoots !== undefined ? { allowedRoots } : {}),
        })
        return { sourceBefore, destination: destinationOutcome, sourceDeleted: true }
      } catch (error) {
        const mapped = mapGuestError(error, 'delete', source.displayPath)
        return {
          sourceBefore,
          destination: destinationOutcome,
          sourceDeleted: false,
          sourceFailure: { code: mapped.code, message: mapped.message },
        }
      }
    })
  }

  override async watch(target: FsTarget, changed: (error?: Error) => void, signal: AbortSignal): Promise<() => Promise<void>> {
    throwIfAborted(signal, 'watch')
    const fullPath = String(target.targetKey)
    const st = await this.stat(target, signal)
    throwIfAborted(signal, 'watch')
    const isDir = st?.type === 'directory'
    const watchRoot = isDir ? fullPath : dirname(fullPath)
    const targetName = isDir ? null : basename(fullPath)
    const client = await getGuestFsClient()
    const unwatch = await client.watch(watchRoot, (ev) => {
      if (targetName === null || ev.name === undefined || ev.name === targetName) {
        changed()
      }
    }).catch(e => { throw mapGuestError(e, 'watch', target.displayPath) })

    const onAbort = () => { void unwatch() }
    signal.addEventListener('abort', onAbort, { once: true })
    return async () => {
      signal.removeEventListener('abort', onAbort)
      await unwatch()
    }
  }
}
