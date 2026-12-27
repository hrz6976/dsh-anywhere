/**
 * `LinuxSubprocessRuntime` (`ctx.subprocess`): Cordis runtime for local Linux and user-opened SSH terminals.
 *
 * - `spawn()`: synchronous handle return wrapping `kernel.spawn(..., { pty: false })` pipes,
 *   bounded tail-keep output collection with shared spill files under `/tmp`, and
 *   SIGTERM → graceMs → SIGKILL cancellation.
 * - `spawnTerminal()`: the verified SSH account shell for SSH workspaces, otherwise a raw PTY over `kwtty` (`detachable: true`) with `unkernel.dev`-grade
 *   smoothness: 64 KiB pre-open input buffer, always-drain output loop yielding every 16 ms or
 *   256 KiB, and direct `resize()` / `SIGWINCH` forwarding.
 */
import { launchPtc, ptcExecutable } from './ptc.ts'
import { commandWriteRoots } from './sandbox.ts'
import { Buffer } from 'node:buffer'
import { appendFile, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute } from 'node:path'
import { PassThrough, Readable, Writable } from 'node:stream'
import { terminal } from '@dsh-browser/ssh-tool'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { isSshWorkspace } from '../../../src/shared/ssh-workspace.ts'
import { Context } from '@deepseek-ai/cordis'
import {
  SubprocessError,
  SubprocessExecutableNotFoundError,
  SubprocessRuntime,
  scrubbedParentEnv,
} from '@deepseek-ai/dsh-subprocess'
import type {
  SubprocessHandle,
  SubprocessOutcome,
  SubprocessOutputMode,
  SubprocessOutputReader,
  SubprocessSpawnSpec,
  SubprocessTerminalEnvironment,
  SubprocessTerminalHandle,
  SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { execInVm, getLinuxLauncher } from '@dsh-browser/vm-bridge'
import type { Pty, Subprocess as UnkernelSubprocess } from 'unkernel/web'
import { linuxEnv } from '../../../src/shared/linux-env.ts'

const SIGNAL_BY_NUM: Readonly<Record<number, NodeJS.Signals>> = {
  1: 'SIGHUP',
  2: 'SIGINT',
  3: 'SIGQUIT',
  6: 'SIGABRT',
  9: 'SIGKILL',
  13: 'SIGPIPE',
  14: 'SIGALRM',
  15: 'SIGTERM',
  20: 'SIGTSTP',
}

const DEFAULT_PATH = '/run/kw/bin:/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
const PTY_PREOPEN_MAX = 65536
const PTY_YIELD_MS = 16
const PTY_YIELD_BYTES = 256 * 1024

function signalName(num: number): NodeJS.Signals {
  return SIGNAL_BY_NUM[num] ?? 'SIGTERM'
}

function buildGuestEnv(overrides?: NodeJS.ProcessEnv): Record<string, string> {
  const base = scrubbedParentEnv()
  const out: Record<string, string> = {
    HOME: '/root',
    PATH: DEFAULT_PATH,
    TERM: 'xterm-256color',
    LANG: 'C.UTF-8',
    MPLCONFIGDIR: '/tmp/matplotlib',
  }
  for (const [k, v] of Object.entries(base)) {
    if (typeof v === 'string' && k !== 'HOME' && k !== 'PATH' && !Object.hasOwn(linuxEnv, k)) out[k] = v
  }
  if (overrides !== undefined) {
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) delete out[k]
      else out[k] = v
    }
  }
  return out
}

class TailCollector implements SubprocessOutputReader {
  private chunks: Uint8Array[] = []
  private keptBytes = 0
  private totalBytes = 0
  private droppedBytes = 0
  private spillPath: string | undefined
  private spillBytes = 0
  private spillChain: Promise<void> = Promise.resolve()
  private spillFailed = false
  private readonly decoder = new TextDecoder()

  constructor(
    private readonly maxBytes: number,
    private readonly spillMaxBytes: number | undefined,
    private readonly spillPrefix: string,
  ) {}

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return
    const copy = chunk.slice()
    this.totalBytes += copy.byteLength
    this.chunks.push(copy)
    this.keptBytes += copy.byteLength
    while (this.keptBytes > this.maxBytes && this.chunks.length > 0) {
      const head = this.chunks[0]!
      const excess = this.keptBytes - this.maxBytes
      if (head.byteLength <= excess) {
        this.chunks.shift()
        this.keptBytes -= head.byteLength
        this.droppedBytes += head.byteLength
      } else {
        this.chunks[0] = head.subarray(excess)
        this.keptBytes -= excess
        this.droppedBytes += excess
      }
    }
    if (this.spillMaxBytes !== undefined && !this.spillFailed && this.droppedBytes > 0 && this.spillBytes < this.spillMaxBytes) {
      const remaining = this.spillMaxBytes - this.spillBytes
      const slice = copy.byteLength <= remaining ? copy : copy.subarray(0, remaining)
      this.spillBytes += slice.byteLength
      this.spillChain = this.spillChain.then(async () => {
        if (this.spillPath === undefined) {
          const dir = await mkdtemp(`${tmpdir()}/${this.spillPrefix}-`)
          this.spillPath = `${dir}/output.log`
        }
        await appendFile(this.spillPath, slice)
      }).catch(() => { this.spillFailed = true })
    }
  }

  async flushSpill(): Promise<void> {
    await this.spillChain
  }

  readFrom(fromByte: number): { text: string; nextOffset: number; lossy: boolean; spillPath?: string } {
    const start = Math.max(0, fromByte)
    const lossy = start < this.droppedBytes
    const merged = new Uint8Array(this.keptBytes)
    let pos = 0
    for (const c of this.chunks) { merged.set(c, pos); pos += c.byteLength }
    const sliceOffset = Math.max(0, start - this.droppedBytes)
    const slice = sliceOffset < merged.byteLength ? merged.subarray(sliceOffset) : new Uint8Array(0)
    return {
      text: this.decoder.decode(slice),
      nextOffset: this.totalBytes,
      lossy,
      ...(this.spillPath !== undefined ? { spillPath: this.spillPath } : {}),
    }
  }
}

function isCollected(mode: SubprocessOutputMode): mode is { maxBytes: number; spill?: { maxBytes: number } } {
  return typeof mode === 'object' && mode !== null
}

function nextMacrotask(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

export class LinuxSubprocessRuntime extends SubprocessRuntime {
  private readonly liveProcs = new Set<{ terminate(): void }>()
  private readonly liveTerminals = new Set<SubprocessTerminalHandle>()

  constructor(ctx: Context) {
    super(ctx)
    ctx.effect(() => () => {
      for (const p of this.liveProcs) p.terminate()
      for (const t of this.liveTerminals) void t.terminate()
    }, 'linux subprocess teardown')
  }

  // The terminal controller resolves its subprocess service through the session's agent context.
  private sshSession() {
    const agent = scopeOf(this.ctx) as Agent | undefined
    return isSshWorkspace(agent?.session?.header.cwd) ? agent : undefined
  }

  override async resolveExecutable(
    command: string,
    env?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) throw new SubprocessError('resolveExecutable aborted', 'SUBPROCESS_SPAWN_FAILED')
    if (this.sshSession()) {
      if (command === 'SSH') return command
      throw new SubprocessExecutableNotFoundError(command)
    }
    if (command === ptcExecutable) return command
    if (command.length === 0) throw new SubprocessExecutableNotFoundError(command, 'command is empty')
    if (!isAbsolute(command) && command.includes('/')) {
      throw new SubprocessExecutableNotFoundError(command, 'relative paths with "/" are not accepted')
    }
    const pathVar = env?.PATH ?? DEFAULT_PATH
    const res = await execInVm('sh', ['-c', 'PATH="$1" command -v -- "$2"', '_', pathVar, command])
    const found = res.stdout.trim()
    if (res.exitCode !== 0 || found.length === 0) {
      throw new SubprocessExecutableNotFoundError(command)
    }
    return found
  }

  override async terminalEnvironment(signal?: AbortSignal): Promise<SubprocessTerminalEnvironment> {
    if (signal?.aborted) throw new SubprocessError('terminalEnvironment aborted', 'SUBPROCESS_SPAWN_FAILED')
    if (this.sshSession()) return { platform: 'posix', defaultShell: 'SSH' }
    const hasBash = await execInVm('sh', ['-c', 'test -x /bin/bash && echo /bin/bash || echo /bin/sh'])
    const shell = hasBash.stdout.trim() || '/bin/sh'
    return { platform: 'posix', defaultShell: shell }
  }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    if (!Array.isArray(spec.argv) || spec.argv.length === 0 || spec.argv[0]!.length === 0) {
      throw new SubprocessError('argv must be a non-empty string array', 'SUBPROCESS_INVALID_ARGV')
    }
    const ptc = launchPtc(spec)
    if (ptc) {
      this.liveProcs.add(ptc)
      const release = () => this.liveProcs.delete(ptc)
      void ptc.done.then(release, release)
      return ptc
    }
    const stdoutStream = spec.stdio.stdout === 'pipe' ? new PassThrough() : undefined
    const stderrStream = spec.stdio.stderr === 'pipe' ? new PassThrough() : undefined
    const stdoutCollector = isCollected(spec.stdio.stdout)
      ? new TailCollector(spec.stdio.stdout.maxBytes, spec.stdio.stdout.spill?.maxBytes, 'spill-out')
      : undefined
    const stderrCollector = isCollected(spec.stdio.stderr)
      ? new TailCollector(spec.stdio.stderr.maxBytes, spec.stdio.stderr.spill?.maxBytes, 'spill-err')
      : undefined

    let guestProc: UnkernelSubprocess | null = null
    let stdinWriter: WritableStreamDefaultWriter<Uint8Array | string> | null = null
    const pendingStdin: Uint8Array[] = []
    let stdinClosed = false
    let terminated = false
    let killTimer: ReturnType<typeof setTimeout> | null = null

    const flushStdin = async () => {
      if (stdinWriter === null) return
      while (pendingStdin.length > 0) {
        const chunk = pendingStdin.shift()!
        await stdinWriter.write(chunk)
      }
      if (stdinClosed) {
        await stdinWriter.close().catch(() => {})
      }
    }

    const stdinStream = spec.stdio.stdin === 'pipe'
      ? new Writable({
        write(chunk: unknown, _enc: BufferEncoding, cb: (error?: Error | null) => void) {
          const u8 = typeof chunk === 'string'
            ? new TextEncoder().encode(chunk)
            : chunk instanceof Uint8Array
              ? chunk
              : new Uint8Array(chunk as ArrayBuffer)
          pendingStdin.push(u8)
          void flushStdin().then(() => cb(), (e: unknown) => cb(e instanceof Error ? e : new Error(String(e))))
        },
        final(cb: (error?: Error | null) => void) {
          stdinClosed = true
          void flushStdin().then(() => cb(), (e: unknown) => cb(e instanceof Error ? e : new Error(String(e))))
        },
      })
      : undefined

    const terminate = (): void => {
      if (terminated) return
      terminated = true
      if (guestProc !== null) {
        try { guestProc.kill('SIGTERM') } catch { /* ignore */ }
        killTimer = setTimeout(() => {
          try { guestProc?.kill('SIGKILL') } catch { /* ignore */ }
        }, Math.max(50, spec.graceMs))
      }
    }

    const onAbort = () => terminate()
    spec.signal?.addEventListener('abort', onAbort, { once: true })

    const tracker = { terminate }
    this.liveProcs.add(tracker)

    const done: Promise<SubprocessOutcome> = (async () => {
      try {
        const launcher = await getLinuxLauncher(commandWriteRoots(spec.argv))
        if (terminated) return { exitCode: null, signal: 'SIGTERM' }
        const ignoreStdin = spec.stdio.stdin === 'ignore'
        const spawnFile = ignoreStdin ? '/bin/sh' : spec.argv[0]!
        const spawnArgs = ignoreStdin
          ? ['-c', 'exec "$@" </dev/null', 'sh', ...spec.argv]
          : spec.argv.slice(1)
        const proc = await launcher.spawn(spawnFile, spawnArgs, {
          pty: false,
          cwd: spec.cwd,
          env: buildGuestEnv(spec.env),
          user: 'root',
        })
        guestProc = proc
        if (terminated) {
          try { proc.kill('SIGTERM') } catch { /* ignore */ }
          killTimer = setTimeout(() => { try { proc.kill('SIGKILL') } catch { /* ignore */ } }, Math.max(50, spec.graceMs))
        }

        // Wire stdin
        stdinWriter = proc.stdin.getWriter()
        if (typeof spec.stdio.stdin === 'object' && 'data' in spec.stdio.stdin) {
          await stdinWriter.write(spec.stdio.stdin.data)
          await stdinWriter.close().catch(() => {})
        } else if (spec.stdio.stdin === 'ignore') {
          await stdinWriter.close().catch(() => {})
        } else {
          await flushStdin()
        }

        const drain = async (
          src: ReadableStream<Uint8Array>,
          pipe: PassThrough | undefined,
          collector: TailCollector | undefined,
        ) => {
          const reader = src.getReader()
          try {
            while (true) {
              const { done: eof, value } = await reader.read()
              if (eof) break
              if (value.byteLength === 0) continue
              if (pipe !== undefined) pipe.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
              if (collector !== undefined) collector.push(value)
            }
          } finally {
            reader.releaseLock()
            pipe?.end()
            await collector?.flushSpill()
          }
        }

        const [ended] = await Promise.all([
          proc.ended,
          drain(proc.stdout, stdoutStream, stdoutCollector),
          drain(proc.stderr, stderrStream, stderrCollector),
        ])

        if (ended.type === 'exit') return { exitCode: ended.code, signal: null }
        if (ended.type === 'signal') return { exitCode: null, signal: signalName(ended.signal) }
        return { exitCode: null, signal: 'SIGTERM' }
      } catch (error) {
        stdoutStream?.end()
        stderrStream?.end()
        throw new SubprocessError(
          `linux subprocess spawn failed for "${spec.argv[0]!}": ${error instanceof Error ? error.message : String(error)}`,
          'SUBPROCESS_SPAWN_FAILED',
          { cause: error },
        )
      } finally {
        if (killTimer !== null) clearTimeout(killTimer)
        spec.signal?.removeEventListener('abort', onAbort)
        this.liveProcs.delete(tracker)
      }
    })()

    return {
      stdin: stdinStream,
      stdout: stdoutStream as Readable | undefined,
      stderr: stderrStream as Readable | undefined,
      control: undefined,
      collected: {
        ...(stdoutCollector !== undefined ? { stdout: stdoutCollector } : {}),
        ...(stderrCollector !== undefined ? { stderr: stderrCollector } : {}),
      },
      done,
      terminate,
      async waitForExit(signal?: AbortSignal): Promise<boolean> {
        if (signal?.aborted) return false
        return await new Promise<boolean>((resolve) => {
          const onSig = () => resolve(false)
          signal?.addEventListener('abort', onSig, { once: true })
          void done.then(
            () => { signal?.removeEventListener('abort', onSig); resolve(true) },
            () => { signal?.removeEventListener('abort', onSig); resolve(true) },
          )
        })
      },
    }
  }

  override async spawnTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    if (!Array.isArray(spec.argv) || spec.argv.length === 0) {
      throw new SubprocessError('spawnTerminal requires non-empty argv', 'SUBPROCESS_INVALID_ARGV')
    }
    const agent = this.sshSession()
    if (agent || isSshWorkspace(spec.cwd) || spec.argv[0] === 'SSH') {
      if (!agent || agent.id !== spec.env?.DSH_SESSION_ID || spec.cwd !== agent.session.header.cwd
        || spec.argv.length !== 2 || spec.argv[0] !== 'SSH' || spec.argv[1] !== '-i') {
        throw new SubprocessError('Invalid SSH terminal target', 'SUBPROCESS_SPAWN_FAILED')
      }
      const handle = await sshTerminal(spec)
      this.liveTerminals.add(handle)
      const release = () => this.liveTerminals.delete(handle)
      void handle.done.then(release, release)
      return handle
    }
    const launcher = await getLinuxLauncher(commandWriteRoots(spec.argv))
    const pty = await launcher.spawnTerminal(spec.argv[0], spec.argv.slice(1), {
      pty: true,
      cols: Math.max(2, spec.cols),
      rows: Math.max(2, spec.rows),
      cwd: spec.cwd,
      env: buildGuestEnv(spec.env),
      term: spec.terminalType || 'xterm-256color',
      detachable: true,
      user: 'root',
    })
    const handle = new LinuxTerminalHandle(pty, spec.graceMs, spec.signal, () => {
      this.liveTerminals.delete(handle)
    })
    this.liveTerminals.add(handle)
    return handle
  }
}

async function sshTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
  const output = new PassThrough()
  let revision = 0
  const pty = await terminal(spec.cwd, spec.cols, spec.rows, (data: Uint8Array) => {
    revision++
    output.write(Buffer.from(data))
  }, spec.signal)
  return {
    pid: 0, // SSH does not expose the remote process id.
    output,
    done: pty.done.then((error: string) => {
      output.end()
      if (error) throw new Error(error)
      return { exitCode: 0, signal: null }
    }),
    async write(data) { pty.write(data) },
    async resize(cols, rows) { pty.resize(cols, rows) },
    async inspectForeground() { return undefined },
    async inspectActivity() { return { state: 'unknown', revision } },
    async signalForeground() { throw new Error('SSH foreground process signals are unavailable') },
    async terminate() { pty.close() },
  }
}

class LinuxTerminalHandle implements SubprocessTerminalHandle {
  readonly pid: number
  readonly output = new PassThrough()
  readonly done: Promise<SubprocessOutcome>
  private preopenBytes = 0
  private closed = false
  private activityRevision = 0
  private lastOutputAt = 0

  constructor(
    private readonly pty: Pty,
    private readonly graceMs: number,
    signal: AbortSignal | undefined,
    onCleanup: () => void,
  ) {
    this.pid = pty.pid

    const onAbort = () => { void this.terminate() }
    signal?.addEventListener('abort', onAbort, { once: true })

    // Always-drain output loop matching `unkernel.dev/web/src/wterms.ts`: yield every 16 ms or 256 KiB.
    const drainPromise = (async () => {
      const reader = pty.output.getReader()
      let sliceStart = performance.now()
      let sliceBytes = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value.byteLength === 0) continue
          this.lastOutputAt = performance.now()
          this.activityRevision += 1
          this.output.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
          sliceBytes += value.byteLength
          if (sliceBytes >= PTY_YIELD_BYTES || performance.now() - sliceStart >= PTY_YIELD_MS) {
            await nextMacrotask()
            sliceStart = performance.now()
            sliceBytes = 0
          }
        }
      } finally {
        reader.releaseLock()
        this.output.end()
      }
    })()

    this.done = (async () => {
      try {
        const [ended] = await Promise.all([pty.ended, drainPromise])
        if (ended.type === 'exit') return { exitCode: ended.code, signal: null }
        if (ended.type === 'signal') return { exitCode: null, signal: signalName(ended.signal) }
        return { exitCode: null, signal: 'SIGHUP' }
      } finally {
        this.closed = true
        signal?.removeEventListener('abort', onAbort)
        onCleanup()
      }
    })()
  }

  async write(data: string): Promise<void> {
    if (this.closed) return
    if (this.preopenBytes + data.length > PTY_PREOPEN_MAX) {
      data = data.slice(0, Math.max(0, PTY_PREOPEN_MAX - this.preopenBytes))
    }
    this.preopenBytes += data.length
    try {
      await this.pty.write(data)
    } finally {
      this.preopenBytes = Math.max(0, this.preopenBytes - data.length)
    }
  }

  async resize(cols: number, rows: number): Promise<void> {
    if (this.closed) return
    this.pty.resize(Math.max(2, Math.floor(cols)), Math.max(2, Math.floor(rows)))
  }

  async inspectForeground(): Promise<{ processGroupId: number; inputWaiting: boolean } | undefined> {
    if (this.closed) return undefined
    return { processGroupId: this.pid, inputWaiting: performance.now() - this.lastOutputAt > 150 }
  }

  async inspectActivity(): Promise<{ state: 'idle' | 'busy' | 'unknown'; revision: number }> {
    const busy = !this.closed && performance.now() - this.lastOutputAt < 250
    return { state: busy ? 'busy' : 'idle', revision: this.activityRevision }
  }

  async signalForeground(sig: 'SIGINT' | 'SIGTERM' | 'SIGKILL' | 'SIGTSTP' | 'SIGHUP'): Promise<number> {
    if (!this.closed) {
      try { this.pty.kill(sig) } catch { /* ignore */ }
    }
    return this.pid
  }

  async terminate(): Promise<void> {
    if (this.closed) {
      await this.done.catch(() => {})
      return
    }
    try { this.pty.kill('SIGHUP') } catch { /* ignore */ }
    const timer = setTimeout(() => {
      if (!this.closed) {
        try { this.pty.kill('SIGKILL') } catch { /* ignore */ }
      }
    }, Math.max(50, this.graceMs))
    try {
      await this.done.catch(() => {})
    } finally {
      clearTimeout(timer)
    }
  }
}
