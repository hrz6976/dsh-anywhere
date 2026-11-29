/**
 * `node:child_process` for the Worker, routing shell work to just-bash.
 *
 * Every process the harness starts arrives here: the agent's `bash` tool and the search tools
 * (`landlock-run --ro … --rw … -- bash -c <script>` or `-- /dsh/bin/rg …`), helpers that run a
 * shell directly, and so on. Shells and any program just-bash implements run in-process on
 * just-bash ({@link createShell}); anything else (the launcher probe, xdg-open, …) falls through to
 * upstream's implementation unchanged.
 */
import { getCommandNames } from 'just-bash/browser'
import * as upstream from '../../../../deepseek-harness/packages/experimental/webworker-runtime/src/node/builtin_modules/implemented/child_process.ts'
import { WorkerChildProcess, type WorkerSpawnOptions } from '../../../../deepseek-harness/packages/experimental/webworker-runtime/src/node/builtin_modules/implemented/child_process.ts'
import { parseLandlockArguments } from '../../../../deepseek-harness/packages/experimental/webworker-runtime/src/shell/process/landlock.ts'
import { rgPath } from '../../../../deepseek-harness/packages/experimental/webworker-runtime/src/node/external_packages/ripgrep.ts'
import { CUSTOM_COMMANDS, createShell } from './runner.ts'
import type { Grants } from './sandbox-fs.ts'

const SHELLS = new Set(['bash', 'sh'])
const DSH_ROOT = '/dsh'

const basename = (path: string): string => path.slice(path.lastIndexOf('/') + 1)
const quote = (word: string): string => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`

let commandNames: Set<string> | undefined
const known = (name: string): boolean => {
  commandNames ??= new Set([...getCommandNames(), ...CUSTOM_COMMANDS.map(c => c.name)])
  return commandNames.has(name)
}

/** The harness's ripgrep argv, adjusted to just-bash's `rg` (no config files, path sort only). */
function ripgrepArgs(args: readonly string[]): string[] {
  return args.filter(a => a !== '--no-config').map(a => a === '--sort=modified' ? '--sort=path' : a)
}

interface ShellJob { readonly script: string; readonly positional: readonly string[] }

/** What to run on just-bash for this argv, or undefined when it is not shell work. */
function shellJob(argv: readonly string[]): ShellJob | undefined {
  const [program, ...args] = argv
  if (program === undefined) return undefined
  const name = program === rgPath ? 'rg' : basename(program)
  if (SHELLS.has(name)) {
    // bash [-l] [-i] -c <script> [$0 [$1…]]  |  bash <file> [args]
    const c = args.findIndex(a => /^-[a-z]*c$/.test(a))
    if (c !== -1) return { script: args[c + 1] ?? '', positional: args.slice(c + 2) }
    const rest = args.filter(a => !/^-[a-z]+$/.test(a))
    if (rest.length === 0) return { script: '', positional: [] }
    return { script: [name, ...rest].map(quote).join(' '), positional: [] }
  }
  if (!known(name)) return undefined
  return { script: [name, ...(name === 'rg' ? ripgrepArgs(args) : args)].map(quote).join(' '), positional: [] }
}

let nextPid = 20_000

function environmentOf(env: WorkerSpawnOptions['env']): Record<string, string> {
  const source = env ?? (globalThis as { process?: { env?: Record<string, string> } }).process?.env ?? {}
  return Object.fromEntries(Object.entries(source).filter((e): e is [string, string] => typeof e[1] === 'string'))
}

function stdioOf(option: WorkerSpawnOptions['stdio']): ('pipe' | 'ignore' | 'inherit')[] {
  if (typeof option === 'string') return [option, option, option] as ('pipe' | 'ignore' | 'inherit')[]
  if (option === undefined) return ['pipe', 'pipe', 'pipe']
  return [0, 1, 2].map(i => (option[i] ?? 'pipe') as 'pipe' | 'ignore' | 'inherit')
}

/** A just-bash run wearing the ChildProcess surface the subprocess service reads. */
class ShellChildProcess extends WorkerChildProcess {
  private readonly controller = new AbortController()
  private done = false

  constructor(job: ShellJob, options: WorkerSpawnOptions, grants: Grants | undefined) {
    super(nextPid++, stdioOf(options.stdio))
    const cwd = options.cwd ?? DSH_ROOT
    // Start after the caller had a chance to attach listeners and write stdin (as upstream does);
    // a macrotask also lets a synchronous `stdin.end()` land first.
    setTimeout(() => {
      const shell = createShell({ cwd, env: environmentOf(options.env), grants })
      shell.exec(job.script, {
        cwd,
        stdin: (this.stdin as { contents?: () => string } | null)?.contents?.() ?? '',
        signal: this.controller.signal,
        ...job.positional.length > 0 ? { args: [...job.positional] } : {},
      }).then(
        (result) => {
          this.output(result.stdout, result.stderr)
          this.finish(result.exitCode, null)
        },
        (error: unknown) => {
          if (this.controller.signal.aborted) { this.finish(null, 'SIGTERM'); return }
          this.output('', `bash: ${error instanceof Error ? error.message : String(error)}\n`)
          this.finish(1, null)
        },
      )
    }, 0)
  }

  private output(stdout: string, stderr: string): void {
    const push = (pipe: { push(text: string): void } | null, text: string): void => { if (pipe !== null && text !== '') pipe.push(text) }
    push(this.stdout, stdout)
    push(this.stderr, stderr)
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.done) return
    this.done = true
    this.exitCode = code
    this.signalCode = signal
    this.stdout?.finish()
    this.stderr?.finish()
    this.emit('exit', code, signal)
    this.emit('close', code, signal)
  }

  override kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.done) return false
    this.controller.abort()
    this.finish(null, signal)
    return true
  }
}

export function spawn(program: string, args: readonly string[] = [], options: WorkerSpawnOptions = {}): WorkerChildProcess {
  let argv: readonly string[] = [program, ...args]
  let grants: Grants | undefined
  if (basename(program) === 'landlock-run') {
    let invocation: ReturnType<typeof parseLandlockArguments>
    try { invocation = parseLandlockArguments(args) } catch { return upstream.spawn(program, args, options) }
    if (invocation.kind !== 'run') return upstream.spawn(program, args, options)
    grants = { readOnly: invocation.readOnly, readWrite: invocation.readWrite }
    argv = invocation.argv
  }
  const job = shellJob(argv)
  if (job === undefined) return upstream.spawn(program, args, options)
  return new ShellChildProcess(job, options, grants)
}

export const { spawnSync, exec, execFile, execFileSync, execSync, fork } = upstream
export const __esModule = true
export default { ...upstream.default, spawn }
