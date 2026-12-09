/**
 * TypeScript port of `vendor/dsh-go/app/lib/remote/ssh/remote_bootstrap.dart`.
 *
 * Manages a loopback-only `dsh web --host 127.0.0.1 --port 0 --no-open`
 * process on a remote POSIX machine under `~/.dsh-app-remote/` (mode 700),
 * sharing the exact on-disk layout with `dsh-go` mobile so one remote machine
 * interoperates across both clients:
 *   - `web.pid` — PID of the managed `dsh web` process
 *   - `web.st`  — process start time (`/proc/$pid/stat` or `ps -o lstart=`) defeating PID reuse
 *   - `web.cmd` — launch command used to start it (mismatches require explicit restart)
 *   - `web.log` — stdout/stderr truncated on start; latest `token=` line gives port + launch token
 */
import type { RemoteDshEndpoint } from './types.ts'

export const DEFAULT_DSH_LAUNCH_COMMAND = 'dsh web'
export const REMOTE_STATE_DIR = '$HOME/.dsh-app-remote'
const TAG = 'DSHAPP'

export interface RemoteShellExecResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

export interface RemoteShellRunner {
  exec(command: string, timeoutMs?: number): Promise<RemoteShellExecResult>
}

export interface RemoteProbe {
  readonly home: string | null
  readonly pid: number | null
  readonly sameCommand: boolean
  readonly launchLine: string | null
  readonly reusable: boolean
}

export class SharedInstanceConflictError extends Error {
  readonly code = 'SHARED_INSTANCE_CONFLICT'
  constructor(message = 'Another managed dsh web instance is already running with a different command or unreadable log. Use "Restart managed DSH" to replace it.') {
    super(message)
    this.name = 'SharedInstanceConflictError'
  }
}

export function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export function remotePathExpr(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (trimmed === '~') return '"$HOME"'
  if (trimmed.startsWith('~/')) return `"$HOME/"${shQuote(trimmed.slice(2))}`
  return shQuote(trimmed)
}

export function parseLaunchUrl(line: string): { port: number; token: string } | null {
  const match = /https?:\/\/[^\s"'<>]+[?&]token=([^&\s"'<>]+)/.exec(line)
  if (!match) return null
  try {
    const parsed = new URL(match[0])
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
    const token = parsed.searchParams.get('token') ?? decodeURIComponent(match[1]!)
    if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) return null
    return { port, token }
  } catch {
    return null
  }
}

function buildPrelude(environment: Readonly<Record<string, string>> = {}): string {
  const lines = ['umask 077']
  for (const [key, value] of Object.entries(environment)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    lines.push(`${key}=${shQuote(value)}; export ${key}`)
  }
  lines.push(`D="${REMOTE_STATE_DIR}"`)
  lines.push(`
_st() {
  if [ -r "/proc/$1/stat" ]; then
    S=$(cat "/proc/$1/stat" 2>/dev/null) || return 1
    S=\${S##*) }
    set -- $S
    [ "$#" -ge 20 ] || return 1
    shift 19
    printf '%s\\n' "$1"
  else
    ps -p "$1" -o lstart= 2>/dev/null
  fi
}
ours() {
  kill -0 "$1" 2>/dev/null || return 1
  if [ -f "$D/web.st" ]; then
    A=$(_st "$1") || return 1
    B=$(cat "$D/web.st" 2>/dev/null) || return 1
    [ -n "$A" ] && [ -n "$B" ] && [ "$A" = "$B" ]
    return $?
  fi
  A=$(ps -p "$1" -o args= 2>/dev/null) || return 1
  case "$A" in
    *'--host 127.0.0.1 --port 0 --no-open'*) return 0;;
    *) return 1;;
  esac
}
`.trim())
  return `${lines.join('\n')}\n`
}

const DSH_SEARCH_SCRIPT = `
if ! command -v dsh >/dev/null 2>&1; then
  F=""
  for c in "$HOME/.local/bin" "$HOME/.npm-global/bin" "$HOME/.npm/bin" "$HOME/.volta/bin" "$HOME/.bun/bin" \\
           "$HOME/.local/share/pnpm" "$HOME/Library/pnpm" /usr/local/bin /opt/homebrew/bin \\
           "$HOME"/.nvm/versions/node/*/bin "$HOME"/.local/share/fnm/node-versions/*/installation/bin; do
    if [ -x "$c/dsh" ]; then F="$c"; fi
  done
  if [ -n "$F" ]; then PATH="$F:$PATH"; export PATH; fi
fi
if ! command -v dsh >/dev/null 2>&1; then printf 'DSHAPP nodsh\\n'; exit 127; fi
printf 'DSHAPP dsh %s\\n' "$(command -v dsh)"
`.trim()

const STOP_OLD_SCRIPT = `
if [ -f "$D/web.pid" ]; then
  P=$(cat "$D/web.pid" 2>/dev/null)
  if [ -n "$P" ] && ours "$P"; then
    if command -v pkill >/dev/null 2>&1; then pkill -TERM -P "$P" 2>/dev/null; fi
    kill "$P" 2>/dev/null
    i=0; while kill -0 "$P" 2>/dev/null && [ $i -lt 10 ]; do sleep 1; i=$((i+1)); done
    ours "$P" && kill -9 "$P" 2>/dev/null
  fi
  rm -f "$D/web.pid"
fi
`.trim()

export function buildProbeScript(
  launchCommand: string = DEFAULT_DSH_LAUNCH_COMMAND,
  environment?: Readonly<Record<string, string>>,
): string {
  const cmd = launchCommand.trim() || DEFAULT_DSH_LAUNCH_COMMAND
  return [
    buildPrelude(environment),
    `printf '${TAG} home %s\\n' "$HOME"`,
    'if [ -f "$D/web.pid" ]; then',
    '  P=$(cat "$D/web.pid" 2>/dev/null)',
    '  if [ -n "$P" ] && ours "$P"; then',
    `    printf '${TAG} alive %s\\n' "$P"`,
    `    if [ "$(cat "$D/web.cmd" 2>/dev/null)" = ${shQuote(cmd)} ]; then printf '${TAG} samecmd\\n'; fi`,
    `    L=$(grep -E 'https?://[^ ]*[?&]token=' "$D/web.log" 2>/dev/null | tail -n 1)`,
    `    printf '${TAG} url %s\\n' "$L"`,
    '  else',
    '    rm -f "$D/web.pid"',
    '  fi',
    'fi',
    'true',
  ].join('\n') + '\n'
}

export function buildStartScript(options?: {
  launchCommand?: string
  workingDirectory?: string
  forceRestart?: boolean
  startTimeoutSeconds?: number
  environment?: Readonly<Record<string, string>>
}): string {
  const cmd = options?.launchCommand?.trim() || DEFAULT_DSH_LAUNCH_COMMAND
  const isDefault = cmd === DEFAULT_DSH_LAUNCH_COMMAND
  const seconds = Math.max(5, Math.min(600, options?.startTimeoutSeconds ?? 60))
  const cwd = options?.workingDirectory?.trim()

  const lines = [
    buildPrelude(options?.environment),
    `printf '${TAG} home %s\\n' "$HOME"`,
    `mkdir -p "$D" || { printf '${TAG} nodir\\n'; exit 70; }`,
    'chmod 700 "$D" 2>/dev/null',
  ]
  if (options?.forceRestart) {
    lines.push(STOP_OLD_SCRIPT)
  } else {
    lines.push(
      'if [ -f "$D/web.pid" ]; then',
      '  P=$(cat "$D/web.pid" 2>/dev/null)',
      `  if [ -n "$P" ] && ours "$P"; then printf '${TAG} shared\\n'; exit 73; fi`,
      'fi',
    )
  }
  if (isDefault) lines.push(DSH_SEARCH_SCRIPT)
  if (cwd) lines.push(`cd ${remotePathExpr(cwd)} 2>/dev/null || printf '${TAG} nocwd\\n'`)
  lines.push(
    `printf '%s' ${shQuote(cmd)} > "$D/web.cmd"`,
    ': > "$D/web.log"',
    'NO_COLOR=1; export NO_COLOR',
    'N=""; if command -v nohup >/dev/null 2>&1; then N=nohup; fi',
    `$N ${cmd} --host 127.0.0.1 --port 0 --no-open </dev/null >>"$D/web.log" 2>&1 &`,
    'P=$!',
    '_st "$P" > "$D/web.st"',
    'printf \'%s\\n\' "$P" > "$D/web.pid"',
    `printf '${TAG} started %s\\n' "$P"`,
    'i=0',
    `while [ $i -lt ${String(seconds)} ]; do`,
    `  L=$(grep -E 'https?://[^ ]*[?&]token=' "$D/web.log" 2>/dev/null | tail -n 1)`,
    `  if [ -n "$L" ]; then printf '${TAG} url %s\\n' "$L"; exit 0; fi`,
    '  if ! kill -0 "$P" 2>/dev/null; then',
    `    printf '${TAG} exited\\n'; tail -n 20 "$D/web.log" 2>/dev/null | sed 's/^/${TAG} log /'; exit 1`,
    '  fi',
    '  sleep 1; i=$((i+1))',
    'done',
    `printf '${TAG} timeout\\n'; tail -n 20 "$D/web.log" 2>/dev/null | sed 's/^/${TAG} log /'; exit 1`,
  )
  return `${lines.join('\n')}\n`
}

export function buildStopScript(environment?: Readonly<Record<string, string>>): string {
  return `${buildPrelude(environment)}${STOP_OLD_SCRIPT}\ntrue\n`
}

/**
 * Wrap a POSIX script in `sh -lc` with a clean EXIT marker so the command
 * returns cleanly even on login shells with noisy `~/.profile` output.
 */
export function wrapPosixCommand(script: string, nonce?: string): { command: string; doneMarker: string } {
  const token = nonce ?? `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const doneMarker = `DSHAPP_DONE_${token}`
  const wrapped = `( trap 'rc=$?; printf "\\n${doneMarker} %s\\n" "$rc"' EXIT; ${script} )`
  return { command: `sh -lc ${shQuote(wrapped)}`, doneMarker }
}

function* taggedLines(stdout: string): Generator<[string, string]> {
  for (const raw of stdout.split('\n')) {
    const line = raw.trimEnd()
    if (!line.startsWith(`${TAG} `)) continue
    const rest = line.slice(TAG.length + 1)
    const idx = rest.indexOf(' ')
    if (idx < 0) yield [rest, '']
    else yield [rest.slice(0, idx), rest.slice(idx + 1)]
  }
}

export function parseProbe(stdout: string): RemoteProbe {
  let home: string | null = null
  let pid: number | null = null
  let sameCommand = false
  let launchLine: string | null = null

  for (const [key, value] of taggedLines(stdout)) {
    switch (key) {
      case 'home':
        home = value || null
        break
      case 'alive': {
        const parsed = Number.parseInt(value.trim(), 10)
        if (Number.isInteger(parsed) && parsed > 0) pid = parsed
        break
      }
      case 'samecmd':
        sameCommand = true
        break
      case 'url':
        launchLine = value.trim() || null
        break
    }
  }

  return {
    home,
    pid,
    sameCommand,
    launchLine,
    reusable: pid !== null && sameCommand && launchLine !== null && parseLaunchUrl(launchLine) !== null,
  }
}

export function parseStart(
  result: RemoteShellExecResult,
  options?: { customCommand?: boolean; command?: string },
): RemoteDshEndpoint {
  let home: string | undefined
  let dshPath: string | undefined
  let pid: number | undefined
  let launchLine: string | null = null
  let noDsh = false
  let shared = false
  let noDir = false
  let exited = false
  let timedOut = false
  const logs: string[] = []

  for (const [key, value] of taggedLines(result.stdout)) {
    switch (key) {
      case 'home':
        if (value) home = value
        break
      case 'dsh':
        if (value) dshPath = value
        break
      case 'started': {
        const parsed = Number.parseInt(value.trim(), 10)
        if (Number.isInteger(parsed) && parsed > 0) pid = parsed
        break
      }
      case 'url':
        launchLine = value.trim() || null
        break
      case 'nodsh':
        noDsh = true
        break
      case 'shared':
        shared = true
        break
      case 'nodir':
        noDir = true
        break
      case 'exited':
        exited = true
        break
      case 'timeout':
        timedOut = true
        break
      case 'log':
        logs.push(value)
        break
    }
  }

  if (shared) throw new SharedInstanceConflictError()
  if (noDsh) {
    throw new Error('Could not find `dsh` on the remote host PATH. Install DeepSeek Harness on the remote machine or specify a custom launch command.')
  }
  if (noDir) throw new Error('Could not create ~/.dsh-app-remote on the remote host.')
  const tail = logs.length > 0 ? `\n${logs.slice(-8).join('\n')}` : ''
  if (exited) {
    throw new Error(`Remote \`${options?.command ?? DEFAULT_DSH_LAUNCH_COMMAND}\` exited before publishing a launch URL.${tail}`)
  }
  if (timedOut) {
    throw new Error(`Timed out waiting for remote \`${options?.command ?? DEFAULT_DSH_LAUNCH_COMMAND}\` to publish a launch URL.${tail}`)
  }

  const parsed = launchLine ? parseLaunchUrl(launchLine) : null
  if (parsed === null) {
    throw new Error(
      `Remote bootstrap failed (exit ${String(result.exitCode)}): no launch URL found.${tail || (result.stderr ? `\n${result.stderr.trim()}` : '')}`,
    )
  }

  return {
    port: parsed.port,
    token: parsed.token,
    pid,
    reused: false,
    home,
    dshPath,
    authority: `127.0.0.1:${String(parsed.port)}`,
  }
}

export class RemoteDshBootstrap {
  private readonly shell: RemoteShellRunner
  private readonly launchCommand: string
  private readonly workingDirectory?: string
  private readonly environment?: Readonly<Record<string, string>>
  private readonly startTimeoutSeconds: number

  constructor(
    shell: RemoteShellRunner,
    options?: {
      launchCommand?: string
      workingDirectory?: string
      environment?: Readonly<Record<string, string>>
      startTimeoutSeconds?: number
    },
  ) {
    this.shell = shell
    this.launchCommand = options?.launchCommand?.trim() || DEFAULT_DSH_LAUNCH_COMMAND
    this.workingDirectory = options?.workingDirectory
    this.environment = options?.environment
    this.startTimeoutSeconds = options?.startTimeoutSeconds ?? 60
  }

  async probe(): Promise<RemoteProbe> {
    const { command } = wrapPosixCommand(buildProbeScript(this.launchCommand, this.environment))
    const res = await this.shell.exec(command, 20_000)
    return parseProbe(res.stdout)
  }

  async ensureRunning(options?: {
    forceRestart?: boolean
    onDetail?: (detail: string) => void
  }): Promise<RemoteDshEndpoint> {
    if (!options?.forceRestart) {
      const probe = await this.probe()
      if (probe.reusable && probe.launchLine) {
        const parsed = parseLaunchUrl(probe.launchLine)!
        options?.onDetail?.(`Reusing remote dsh web on 127.0.0.1:${String(parsed.port)}`)
        return {
          port: parsed.port,
          token: parsed.token,
          pid: probe.pid ?? undefined,
          reused: true,
          home: probe.home ?? undefined,
          authority: `127.0.0.1:${String(parsed.port)}`,
        }
      }
      if (probe.pid !== null) {
        throw new SharedInstanceConflictError()
      }
    }

    options?.onDetail?.('Starting remote dsh web…')
    const { command } = wrapPosixCommand(buildStartScript({
      launchCommand: this.launchCommand,
      workingDirectory: this.workingDirectory,
      forceRestart: options?.forceRestart,
      startTimeoutSeconds: this.startTimeoutSeconds,
      environment: this.environment,
    }))
    const res = await this.shell.exec(command, (this.startTimeoutSeconds + 20) * 1000)
    return parseStart(res, {
      customCommand: this.launchCommand !== DEFAULT_DSH_LAUNCH_COMMAND,
      command: this.launchCommand,
    })
  }

  async stop(): Promise<void> {
    const { command } = wrapPosixCommand(buildStopScript(this.environment))
    await this.shell.exec(command, 15_000)
  }
}
