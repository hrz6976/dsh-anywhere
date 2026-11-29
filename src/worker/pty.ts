/**
 * `node-pty` for the Worker: a line-disciplined terminal session over just-bash.
 *
 * Upstream's runtime stubs `node-pty` with "not implemented", so the terminal panel could never
 * start. A browser has no processes or TTYs; this shim gives the panel what it needs from a pty:
 * it echoes keystrokes and edits the current line (Backspace, Ctrl-C, Ctrl-U, Ctrl-D), runs each
 * entered line on just-bash (the same shell and commands the agent's `bash` tool uses), carries the
 * environment and working directory from one line to the next, and translates newlines for xterm.
 *
 * Not a real TTY: full-screen programs and interactive prompts are unavailable.
 */
import { registerProcess, releaseProcess } from '#dsh-runtime/node/process-table.ts'
import { setGitProgressSink } from './shell/commands/git.ts'
import { createShell } from './shell/runner.ts'

interface Disposable { dispose(): void }
type Listener<T> = (value: T) => void

function emitter<T>() {
  const listeners = new Set<Listener<T>>()
  return {
    on: (listener: Listener<T>): Disposable => {
      listeners.add(listener)
      return { dispose: () => { listeners.delete(listener) } }
    },
    emit: (value: T): void => { for (const listener of [...listeners]) listener(value) },
  }
}

interface PtyOptions { cwd?: string; env?: Record<string, string | undefined>; cols?: number; rows?: number; name?: string }

const toTerminal = (text: string): string => text.replace(/\r?\n/g, '\r\n')

class WorkerPty {
  readonly pid: number
  readonly process = 'bash'
  cols: number
  rows: number
  private cwd: string
  private readonly home: string
  private line = ''
  private env: Record<string, string>
  private running: AbortController | undefined
  private exited = false
  private readonly data = emitter<string>()
  private readonly exit = emitter<{ exitCode: number; signal?: number }>()
  readonly onData = this.data.on
  readonly onExit = this.exit.on

  constructor(options: PtyOptions) {
    const entry = registerProcess()
    this.pid = entry.pid
    entry.process = {
      interrupt: () => { this.kill('SIGTERM') },
      destroy: () => { this.kill('SIGKILL') },
    }
    this.cols = options.cols ?? 80
    this.rows = options.rows ?? 24
    this.env = Object.fromEntries(Object.entries(options.env ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string'))
    this.home = this.env.HOME ?? '/dsh/home'
    this.cwd = options.cwd ?? this.home
    queueMicrotask(() => {
      this.print('>> Simulated bash running locally in your browser <<\r\n')
      this.prompt()
    })
  }

  private print(text: string): void { if (!this.exited) this.data.emit(text) }

  private prompt(): void {
    const shown = this.cwd === this.home ? '~' : this.cwd.startsWith(`${this.home}/`) ? `~${this.cwd.slice(this.home.length)}` : this.cwd
    this.print(`\x1b[1;34m${shown}\x1b[0m $ `)
  }

  write(input: string | Uint8Array): void {
    const text = typeof input === 'string' ? input : new TextDecoder().decode(input)
    for (const char of text) {
      if (this.running !== undefined) {
        if (char === '\x03') { this.running.abort(); this.print('^C\r\n') }
        continue
      }
      switch (char) {
        case '\r': case '\n':
          this.print('\r\n')
          this.submit(this.line)
          this.line = ''
          break
        case '\x7f': case '\b':
          if (this.line.length > 0) { this.line = this.line.slice(0, -1); this.print('\b \b') }
          break
        case '\x03':
          this.line = ''
          this.print('^C\r\n')
          this.prompt()
          break
        case '\x15':
          this.print('\b \b'.repeat(this.line.length))
          this.line = ''
          break
        case '\x04':
          if (this.line === '') this.kill()
          break
        case '\x1b':
          // Arrow keys and other escape sequences have no line-editing meaning here.
          break
        default:
          if (char >= ' ') { this.line += char; this.print(char) }
      }
    }
  }

  private submit(raw: string): void {
    const command = raw.trim()
    if (command === '') { this.prompt(); return }
    if (command === 'exit' || command.startsWith('exit ')) { this.kill(); return }
    if (command === 'clear') { this.print('\x1b[2J\x1b[H'); this.prompt(); return }
    const controller = new AbortController()
    this.running = controller
    const shell = createShell({ cwd: this.cwd, env: this.env })
    // Live progress for long git transfers; cleared before the command's buffered output prints.
    let progress = false
    setGitProgressSink((line) => { progress = true; this.print(`\r\x1b[2K\x1b[2m${line}\x1b[0m`) })
    const clearProgress = (): void => {
      setGitProgressSink(undefined)
      if (progress) this.print('\r\x1b[2K')
    }
    shell.exec(command, { cwd: this.cwd, env: this.env, signal: controller.signal }).then((result) => {
      clearProgress()
      if (this.running !== controller) return
      this.print(toTerminal(result.stdout))
      this.print(toTerminal(result.stderr))
      this.env = { ...result.env }
      if (typeof result.env.PWD === 'string' && result.env.PWD !== '') this.cwd = result.env.PWD
    }, (error: unknown) => {
      clearProgress()
      if (!controller.signal.aborted) this.print(`${error instanceof Error ? error.message : String(error)}\r\n`)
    }).finally(() => {
      if (this.running !== controller) return
      this.running = undefined
      this.prompt()
    })
  }

  resize(cols: number, rows: number): void { this.cols = cols; this.rows = rows }
  clear(): void {}
  pause(): void {}
  resume(): void {}

  kill(_signal?: string): void {
    if (this.exited) return
    releaseProcess(this.pid)
    this.running?.abort()
    this.exited = true
    this.exit.emit({ exitCode: 0 })
  }
}

export function spawn(_file: string, _args: string[] | string, options: PtyOptions = {}): WorkerPty {
  return new WorkerPty(options)
}

export function open(): never {
  throw new Error('node-pty: open() is unavailable in the browser Worker')
}

export const __esModule = true
export default { spawn, open }
