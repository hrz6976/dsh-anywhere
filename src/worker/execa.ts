/**
 * Lightweight VM-backed `execa` shim for the Worker host.
 *
 * Runs Node tools in Edge.js and other commands in the Alpine
 * Linux VM (`unkernel`) over `kwtty` pipes,
 * supporting the subset of execa v10 options and result fields used by upstream
 * `deepseek-harness` packages (`plugin-market`, `plugin-manager`, `forge-github`,
 * `forge-gitlab`).
 */
import { Buffer } from 'buffer'
import { EventEmitter } from 'node:events'
import { appendFile, writeFile } from 'node:fs/promises'
import { PassThrough, type Readable } from 'node:stream'
import type { Subprocess as UnkernelSubprocess } from 'unkernel/web'
import { linuxEnv } from '../shared/linux-env.ts'
import { edgeKernel } from './modules/edge/index.ts'
import { getLinuxLauncher } from './vm/boot.ts'

const DEFAULT_PATH = '/run/kw/bin:/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
const DEFAULT_MAX_BUFFER = 100 * 1024 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder()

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

export type ExecaStdioOption =
  | 'pipe'
  | 'ignore'
  | 'inherit'
  | { readonly file: string; readonly append?: boolean }

export interface ExecaOptions {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly extendEnv?: boolean
  readonly stdin?: 'pipe' | 'ignore' | 'inherit'
  readonly stdout?: ExecaStdioOption
  readonly stderr?: ExecaStdioOption
  readonly input?: string | Uint8Array
  readonly encoding?: 'utf8' | 'buffer'
  readonly stripFinalNewline?: boolean
  readonly buffer?: boolean
  readonly maxBuffer?: number | { readonly stdout?: number; readonly stderr?: number }
  readonly timeout?: number
  readonly cancelSignal?: AbortSignal
  readonly killSignal?: NodeJS.Signals
  readonly killDescendants?: boolean
  readonly reject?: boolean
}

export interface ExecaResult<Output extends string | Uint8Array = string> {
  readonly command: string
  readonly escapedCommand: string
  readonly exitCode: number | undefined
  readonly signal: NodeJS.Signals | undefined
  readonly stdout: Output
  readonly stderr: Output
  readonly failed: boolean
  readonly timedOut: boolean
  readonly isCanceled: boolean
  readonly isMaxBuffer: boolean
  readonly shortMessage: string
  readonly message: string
  readonly code?: string
}

export interface ExecaSubprocess<Output extends string | Uint8Array = string> extends Promise<ExecaResult<Output>> {
  readonly pid: number | undefined
  readonly stdout: Readable | null
  readonly stderr: Readable | null
  readonly nodeChildProcess: EventEmitter
  kill(signal?: NodeJS.Signals): boolean
}

type CommandProcess = Pick<UnkernelSubprocess, 'stdin' | 'stdout' | 'stderr' | 'ended' | 'kill'>
export type VmProvider = (file: string) => Promise<{ kernel: {
  spawn(file: string, args: string[], options: { cwd?: string; env: Record<string, string>; pty: false; user: 'root' }): Promise<CommandProcess>
} }>

function signalName(num: number): NodeJS.Signals {
  return SIGNAL_BY_NUM[num] ?? 'SIGTERM'
}

function escapeArg(arg: string): string {
  return /^[\w./:@%+=,-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`
}

function formatCommand(file: string, args: readonly string[]): { command: string; escapedCommand: string } {
  const parts = [file, ...args]
  return {
    command: parts.join(' '),
    escapedCommand: parts.map(escapeArg).join(' '),
  }
}

function buildEnv(options: ExecaOptions): Record<string, string> {
  const out: Record<string, string> = {
    HOME: '/root',
    PATH: DEFAULT_PATH,
    TERM: 'xterm-256color',
    LANG: 'C.UTF-8',
  }
  if (options.extendEnv !== false && typeof process !== 'undefined' && process.env !== undefined) {
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === 'string' && k !== 'HOME' && k !== 'PATH' && !Object.hasOwn(linuxEnv, k)) out[k] = v
    }
  }
  if (options.env !== undefined) {
    for (const [k, v] of Object.entries(options.env)) {
      if (v === undefined) delete out[k]
      else out[k] = v
    }
  }
  return out
}

function resolveMaxBuffer(maxBuffer: ExecaOptions['maxBuffer'], stream: 'stdout' | 'stderr'): number {
  if (typeof maxBuffer === 'number') return maxBuffer
  if (typeof maxBuffer === 'object' && maxBuffer !== null) return maxBuffer[stream] ?? DEFAULT_MAX_BUFFER
  return DEFAULT_MAX_BUFFER
}

function formatOutput(
  chunks: readonly Uint8Array[],
  encoding: 'utf8' | 'buffer',
  stripFinalNewline: boolean,
): string | Uint8Array {
  const buf = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks)
  if (encoding === 'buffer') return buf
  const text = decoder.decode(buf)
  return stripFinalNewline ? text.replace(/\r?\n$/, '') : text
}

function isFileTarget(stdio: ExecaStdioOption | undefined): stdio is { readonly file: string; readonly append?: boolean } {
  return typeof stdio === 'object' && stdio !== null && 'file' in stdio
}

function isNotFoundError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT') return true
  const msg = error instanceof Error ? error.message : String(error)
  return /\bENOENT\b|no such file|not found/i.test(msg)
}

let nextSyntheticPid = 1000

export function createExeca(getVm: VmProvider = async file => ({
  kernel: ['node', 'npm', 'pnpm', 'npx'].includes(file) ? edgeKernel : await getLinuxLauncher(),
})) {
  function execa(
    file: string,
    argsOrOptions?: readonly string[] | ExecaOptions,
    maybeOptions?: ExecaOptions,
  ): ExecaSubprocess<any> {
    const args: readonly string[] = Array.isArray(argsOrOptions) ? argsOrOptions : []
    const options: ExecaOptions = Array.isArray(argsOrOptions)
      ? (maybeOptions ?? {})
      : ((argsOrOptions as ExecaOptions | undefined) ?? {})

    const { command, escapedCommand } = formatCommand(file, args)
    const encoding = options.encoding ?? 'utf8'
    const stripFinalNewline = options.stripFinalNewline ?? true
    const shouldBuffer = options.buffer ?? true
    const reject = options.reject ?? true
    const killSignal: NodeJS.Signals = options.killSignal ?? 'SIGTERM'
    const stdoutOpt = options.stdout ?? 'pipe'
    const stderrOpt = options.stderr ?? 'pipe'
    const stdoutMax = resolveMaxBuffer(options.maxBuffer, 'stdout')
    const stderrMax = resolveMaxBuffer(options.maxBuffer, 'stderr')

    const stdoutPipe = stdoutOpt === 'pipe' ? new PassThrough() : null
    const stderrPipe = stderrOpt === 'pipe' ? new PassThrough() : null
    const nodeChildProcess = new EventEmitter()
    const syntheticPid = nextSyntheticPid++

    let guestProc: CommandProcess | null = null
    let killed = false
    let timedOut = false
    let isCanceled = false
    let isMaxBuffer = false

    const kill = (signal: NodeJS.Signals = killSignal): boolean => {
      killed = true
      if (guestProc === null) return false
      try {
        guestProc.kill(signal)
        return true
      } catch {
        return false
      }
    }

    const settle = (result: ExecaResult<any>): ExecaResult<any> => {
      if (result.failed && reject) {
        throw Object.assign(new Error(result.message), result)
      }
      return result
    }

    const run = async (): Promise<ExecaResult<any>> => {
      const stdoutChunks: Uint8Array[] = []
      const stderrChunks: Uint8Array[] = []
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined

      const onAbort = () => {
        isCanceled = true
        kill(killSignal)
      }

      if (options.cancelSignal?.aborted) {
        isCanceled = true
        stdoutPipe?.end()
        stderrPipe?.end()
        nodeChildProcess.emit('exit', null, killSignal)
        const shortMessage = `Command was canceled: ${command}`
        return settle({
          command,
          escapedCommand,
          exitCode: undefined,
          signal: undefined,
          stdout: encoding === 'buffer' ? Buffer.alloc(0) : '',
          stderr: encoding === 'buffer' ? Buffer.alloc(0) : '',
          failed: true,
          timedOut: false,
          isCanceled: true,
          isMaxBuffer: false,
          shortMessage,
          message: shortMessage,
        })
      }

      options.cancelSignal?.addEventListener('abort', onAbort, { once: true })
      if (options.timeout !== undefined && options.timeout > 0) {
        timeoutTimer = setTimeout(() => {
          timedOut = true
          kill(killSignal)
        }, options.timeout)
      }

      let outcome: ExecaResult<any>
      try {
        if (isFileTarget(stdoutOpt) && !stdoutOpt.append) await writeFile(stdoutOpt.file, '')
        if (isFileTarget(stderrOpt) && !stderrOpt.append) await writeFile(stderrOpt.file, '')

        const { kernel } = await getVm(file)
        if (killed) {
          stdoutPipe?.end()
          stderrPipe?.end()
          nodeChildProcess.emit('exit', null, killSignal)
          const shortMessage = timedOut
            ? `Command timed out after ${String(options.timeout)} milliseconds: ${command}`
            : `Command was canceled: ${command}`
          outcome = {
            command,
            escapedCommand,
            exitCode: undefined,
            signal: undefined,
            stdout: encoding === 'buffer' ? Buffer.alloc(0) : '',
            stderr: encoding === 'buffer' ? Buffer.alloc(0) : '',
            failed: true,
            timedOut,
            isCanceled,
            isMaxBuffer: false,
            shortMessage,
            message: shortMessage,
          }
        } else {
          const proc = await kernel.spawn(file, [...args], {
            pty: false,
            cwd: options.cwd,
            env: buildEnv(options),
            user: 'root',
          })
          guestProc = proc

          if (killed) {
            try { proc.kill(killSignal) } catch { /* ignore */ }
          }

          const stdinWriter = proc.stdin.getWriter()
          try {
            if (options.input !== undefined) {
              const bytes = typeof options.input === 'string' ? encoder.encode(options.input) : options.input
              await stdinWriter.write(bytes)
            }
          } finally {
            await stdinWriter.close().catch(() => {})
          }

          const drain = async (
            src: ReadableStream<Uint8Array>,
            stdioOpt: ExecaStdioOption,
            pipe: PassThrough | null,
            chunks: Uint8Array[],
            maxBytes: number,
          ): Promise<void> => {
            const reader = src.getReader()
            let totalBytes = 0
            const fileTarget = isFileTarget(stdioOpt) ? stdioOpt.file : undefined
            try {
              while (true) {
                const { done, value } = await reader.read()
                if (done) break
                if (value.byteLength === 0) continue
                const copy = value.slice()
                if (pipe !== null && !pipe.destroyed) {
                  pipe.write(Buffer.from(copy.buffer, copy.byteOffset, copy.byteLength))
                }
                if (fileTarget !== undefined) {
                  await appendFile(fileTarget, copy)
                } else if (shouldBuffer && stdioOpt !== 'ignore') {
                  if (totalBytes + copy.byteLength > maxBytes) {
                    const keep = Math.max(0, maxBytes - totalBytes)
                    if (keep > 0) {
                      chunks.push(copy.subarray(0, keep))
                      totalBytes += keep
                    }
                    isMaxBuffer = true
                    kill(killSignal)
                    break
                  }
                  chunks.push(copy)
                  totalBytes += copy.byteLength
                }
              }
            } finally {
              reader.releaseLock()
              pipe?.end()
            }
          }

          const endedPromise = proc.ended.then((ended) => {
            const code = ended.type === 'exit' ? ended.code : null
            const sig = ended.type === 'signal' ? signalName(ended.signal) : null
            nodeChildProcess.emit('exit', code, sig)
            return ended
          })

          const [ended] = await Promise.all([
            endedPromise,
            drain(proc.stdout, stdoutOpt, stdoutPipe, stdoutChunks, stdoutMax),
            drain(proc.stderr, stderrOpt, stderrPipe, stderrChunks, stderrMax),
          ])

          const exitCode = ended.type === 'exit' ? ended.code : undefined
          const signal = ended.type === 'signal' ? signalName(ended.signal) : undefined
          const failed = timedOut || isCanceled || isMaxBuffer || exitCode !== 0
          const stdout = shouldBuffer && stdoutOpt !== 'ignore' && !isFileTarget(stdoutOpt)
            ? formatOutput(stdoutChunks, encoding, stripFinalNewline)
            : (encoding === 'buffer' ? Buffer.alloc(0) : '')
          const stderr = shouldBuffer && stderrOpt !== 'ignore' && !isFileTarget(stderrOpt)
            ? formatOutput(stderrChunks, encoding, stripFinalNewline)
            : (encoding === 'buffer' ? Buffer.alloc(0) : '')

          let shortMessage = ''
          if (timedOut) shortMessage = `Command timed out after ${String(options.timeout)} milliseconds: ${command}`
          else if (isCanceled) shortMessage = `Command was canceled: ${command}`
          else if (isMaxBuffer) shortMessage = `Command output exceeded maxBuffer: ${command}`
          else if (signal !== undefined) shortMessage = `Command was killed with ${signal}: ${command}`
          else if (exitCode !== 0) shortMessage = `Command failed with exit code ${String(exitCode)}: ${command}`

          const stderrText = typeof stderr === 'string' ? stderr : decoder.decode(stderr)
          const message = stderrText ? `${shortMessage}\n${stderrText}` : shortMessage

          outcome = {
            command,
            escapedCommand,
            exitCode,
            signal,
            stdout,
            stderr,
            failed,
            timedOut,
            isCanceled,
            isMaxBuffer,
            shortMessage,
            message,
          }
        }
      } catch (error) {
        stdoutPipe?.end()
        stderrPipe?.end()
        nodeChildProcess.emit('exit', null, null)
        const enoent = isNotFoundError(error)
        const code = enoent ? 'ENOENT' : (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : undefined)
        const detail = error instanceof Error ? error.message : String(error)
        const shortMessage = enoent
          ? `Command failed with ENOENT: ${command}\nspawn ${file} ENOENT`
          : `Command failed: ${command}\n${detail}`
        outcome = {
          command,
          escapedCommand,
          exitCode: undefined,
          signal: undefined,
          stdout: encoding === 'buffer' ? Buffer.alloc(0) : '',
          stderr: encoding === 'buffer' ? Buffer.alloc(0) : '',
          failed: true,
          timedOut,
          isCanceled,
          isMaxBuffer,
          shortMessage,
          message: shortMessage,
          ...(code === undefined ? {} : { code }),
        }
      } finally {
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
        options.cancelSignal?.removeEventListener('abort', onAbort)
      }

      return settle(outcome)
    }

    const subprocess = run() as ExecaSubprocess<any>
    Object.defineProperties(subprocess, {
      pid: { value: syntheticPid, enumerable: true },
      stdout: { value: stdoutPipe, enumerable: true },
      stderr: { value: stderrPipe, enumerable: true },
      nodeChildProcess: { value: nodeChildProcess, enumerable: true },
      kill: { value: kill, enumerable: true },
    })
    return subprocess
  }

  return execa
}

export const execa = createExeca()
export const execaModule = Object.freeze({
  __esModule: true,
  execa,
  default: Object.freeze({ execa }),
})
