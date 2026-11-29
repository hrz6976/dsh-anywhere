/**
 * The Worker's shell: just-bash over the harness VFS, with dsh-browser's extensions registered as
 * just-bash custom commands.
 *
 * Permission model (one place, aligned with just-bash's "the shell sees what it is given"):
 * - Filesystem: the harness sandbox's `landlock-run` grants (computed upstream from the session's
 *   file policy) become a {@link SandboxFileSystem} handed to just-bash. Every command — built-in or
 *   custom, `git` included — reads and writes through it, so confinement needs no per-command code.
 * - Execution: just-bash execution limits bound runaway scripts (the host Worker runs them inline).
 * - Network: `curl` routes cross-origin HTTP(S) requests through the same-origin `/_relay/fetch`
 *   CORS proxy (falling back to direct `fetch` when no relay is configured).
 */
import { Bash, type BashOptions, type CustomCommand, type IFileSystem } from 'just-bash/browser'
import { resolveRelayBase } from '../../shared/protocol.ts'
import { archiveCommands } from './commands/archive.ts'
import { gitCommand } from './commands/git.ts'
import { pdftotextCommand } from './commands/pdftotext.ts'
import { pythonCommands } from './commands/python.ts'
import { rgCommand } from './commands/rg.ts'
import { unameCommand } from './commands/uname.ts'
import { type Grants, SandboxFileSystem } from './sandbox-fs.ts'
import { VfsFileSystem } from './vfs-fs.ts'

/** Extensions registered into every shell. */
export const CUSTOM_COMMANDS: CustomCommand[] = [gitCommand, pdftotextCommand, rgCommand, unameCommand, ...archiveCommands, ...pythonCommands]

const vfsFileSystem = new VfsFileSystem()

const DEFAULT_FETCH_TIMEOUT_MS = 30_000

const shellFetch: NonNullable<BashOptions['fetch']> = async (url, options = {}) => {
  const origin = typeof self !== 'undefined' && typeof self.location?.origin === 'string' ? self.location.origin : ''
  const relayBase = origin === '' ? '' : resolveRelayBase(origin)
  const parsed = new URL(url)
  const useRelay = relayBase !== '' && (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== origin
  const target = useRelay
    ? `${relayBase}/fetch?url=${encodeURIComponent(url)}${options.followRedirects === false ? '&redirect=manual' : ''}`
    : url

  const method = (options.method ?? 'GET').toUpperCase()
  const controller = new AbortController()
  const onAbort = (): void => { controller.abort(options.signal?.reason) }
  if (options.signal?.aborted) controller.abort(options.signal.reason)
  else options.signal?.addEventListener('abort', onAbort, { once: true })
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  const timer = timeoutMs > 0 ? setTimeout(() => { controller.abort(new DOMException('The operation was aborted', 'AbortError')) }, timeoutMs) : undefined

  try {
    const init: RequestInit = {
      method,
      headers: options.headers,
      signal: controller.signal,
      redirect: options.followRedirects === false ? 'manual' : 'follow',
    }
    if (options.body !== undefined && method !== 'GET' && method !== 'HEAD') init.body = options.body
    const response = await globalThis.fetch(target, init)
    const body = new Uint8Array(await response.arrayBuffer())
    const headers: Record<string, string> = {}
    response.headers.forEach((value, key) => {
      const lower = key.toLowerCase()
      if (lower !== 'x-dsh-final-url') headers[lower] = value
    })
    return {
      status: response.status,
      statusText: response.statusText,
      headers,
      body,
      url: response.headers.get('x-dsh-final-url') ?? (useRelay ? url : response.url || url),
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

export interface ShellOptions {
  readonly cwd: string
  readonly env: Record<string, string>
  /** Sandbox grants from `landlock-run`; absent means unconfined (the user's own terminal). */
  readonly grants?: Grants
}

export function createShell({ cwd, env, grants }: ShellOptions): Bash {
  const fs: IFileSystem = grants === undefined ? vfsFileSystem : new SandboxFileSystem(vfsFileSystem, grants, cwd)
  return new Bash({
    fs,
    cwd,
    env,
    customCommands: CUSTOM_COMMANDS,
    fetch: shellFetch,
    defenseInDepth: false,
    executionLimits: { maxCommandCount: 100_000, maxLoopIterations: 1_000_000, maxCallDepth: 200 },
    processInfo: { pid: 1, ppid: 0, uid: 1000, gid: 1000 },
  })
}
