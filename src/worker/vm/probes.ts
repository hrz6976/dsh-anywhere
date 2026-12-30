import type { WorkerHost } from '#dsh-runtime/worker-host.ts'
import type { FsWriteOptions } from '@deepseek-ai/dsh-fs'
import { execInVm } from './boot.ts'

export async function runVmRuntimeProbe(host: WorkerHost | undefined) {
  const modules = host?.modules
  if (modules === undefined) throw new Error('dsh-browser: host modules not ready')

  const { Context } = await modules.internal.import('@deepseek-ai/cordis') as {
    Context: new () => {
      use(p: unknown, config?: unknown): Promise<{ dispose(): Promise<void> }>
      fiber: { dispose(): Promise<void> }
      provide(name: string): void
      set(name: string, value: unknown): void
      fs: {
        sandboxMode?: string
        resolve(p: string, o?: { cwd?: string }): Promise<{ targetKey: string; displayPath: string }>
        writeText(t: unknown, c: string, options: FsWriteOptions): Promise<{ operation: string; version: string }>
        readText(t: unknown): Promise<string>
        editText(t: unknown, req: { oldString: string; newString: string; replaceAll: boolean }, e?: { version: string }, s?: AbortSignal, p?: unknown): Promise<{ version: string; before: string; after: string }>
        patchText(t: unknown, hunks: unknown[], e?: { version: string }, s?: AbortSignal, p?: unknown): Promise<{ version: string; before: string; after: string }>
        listDir(t: unknown): Promise<Array<{ name: string; type: string; version?: string }>>
        deleteFile(t: unknown, e?: { version: string }, s?: AbortSignal, p?: unknown): Promise<{ before: string | null }>
        watch(t: unknown, cb: (err?: Error) => void, signal: AbortSignal): Promise<() => Promise<void>>
      }
      subprocess: {
        resolveExecutable(cmd: string): Promise<string>
        terminalEnvironment(): Promise<{ platform: string; defaultShell?: string }>
        spawn(spec: Record<string, unknown>): {
          collected: { stdout?: { readFrom(n: number): { text: string; spillPath?: string } }; stderr?: { readFrom(n: number): { text: string } } }
          done: Promise<{ exitCode: number | null; signal: string | null }>
          terminate(): void
        }
        spawnTerminal(spec: Record<string, unknown>): Promise<{
          pid: number
          output: AsyncIterable<Buffer | string>
          done: Promise<{ exitCode: number | null; signal: string | null }>
          write(data: string): Promise<void>
          resize(cols: number, rows: number): Promise<void>
          signalForeground(sig: string): Promise<number>
          terminate(): Promise<void>
        }>
      }
      sandbox: {
        confine(argv: readonly string[], policy: Record<string, unknown>): Promise<{ argv: string[]; enforcement: string; denialSignatures: readonly string[] }>
      }
    }
  }
  const { parsePatch } = await modules.internal.import('@deepseek-ai/dsh-fs-patch') as {
    parsePatch(text: string): Array<{ type: string; hunks?: unknown[] }>
  }
  const runtimeMod = await modules.internal.import('@dsh-browser/linux-runtime') as {
    LinuxSubprocessRuntime: unknown
    LinuxSandboxProvider: unknown
  }

  const root = '/workspaces/default/runtime-probe'
  const ctx = new Context()
  const mockPolicy = {
    defaultMode: 'workspace-write',
    resolve: () => ({ mode: 'workspace-write', workspaceRoot: root, additionalWritableRoots: [] }),
  }
  ctx.provide('sandboxPolicy')
  ctx.set('sandboxPolicy', mockPolicy)
  const fsModule = await modules.internal.import('@deepseek-ai/dsh-fs-sandbox') as { default: unknown }
  await ctx.use(fsModule.default, { cwd: root })
  await ctx.use(runtimeMod.LinuxSubprocessRuntime)
  await ctx.use(runtimeMod.LinuxSandboxProvider)

  try {
    await execInVm('sh', ['-ec', `rm -rf ${root} && mkdir -p ${root} /root/.dsh/attachments`])

    const target = await ctx.fs.resolve('app.txt')
    const w1 = await ctx.fs.writeText(target, 'line1\nline2\nline3\n', { createMode: 0o644, expected: { kind: 'createIfAbsent' } })
    const edited = await ctx.fs.editText(target, { oldString: 'line2', newString: 'LINE_TWO', replaceAll: false }, { version: w1.version })
    const parsed = parsePatch('*** Begin Patch\n*** Update File: app.txt\n@@\n line1\n-LINE_TWO\n+PATCHED_TWO\n line3\n*** End Patch')
    await ctx.fs.patchText(target, parsed[0]!.hunks!, { version: edited.version })
    const readFinal = await ctx.fs.readText(target)

    let staleCode: string | null = null
    try {
      await ctx.fs.editText(target, { oldString: 'line1', newString: 'x', replaceAll: false }, { version: w1.version })
    } catch (e) {
      staleCode = (e as { code?: string }).code ?? String(e)
    }

    let deniedCode: string | null = null
    try {
      const outside = await ctx.fs.resolve('/etc/should-fail')
      await ctx.fs.writeText(outside, 'nope', { createMode: 0o644 })
    } catch (e) {
      deniedCode = (e as { code?: string }).code ?? String(e)
    }

    const dirTarget = await ctx.fs.resolve(root)
    const listed = await ctx.fs.listDir(dirTarget)

    const watchAbort = new AbortController()
    let hitWatch: (() => void) | null = null
    const watchedPromise = new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), 5000)
      hitWatch = () => { clearTimeout(t); resolve(true) }
    })
    const stopWatch = await ctx.fs.watch(dirTarget, () => { hitWatch?.() }, watchAbort.signal)
    await execInVm('sh', ['-ec', `printf "from-bash\\n" > ${root}/bash.txt`])
    const watched = await watchedPromise
    await stopWatch()

    const shPath = await ctx.subprocess.resolveExecutable('sh')
    const termEnv = await ctx.subprocess.terminalEnvironment()

    const proc = ctx.subprocess.spawn({
      argv: ['sh', '-c', 'cat && echo err-line >&2'],
      cwd: root,
      stdio: { stdin: { data: 'stdin-hello\n' }, stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
      graceMs: 200,
    })
    const outcome = await proc.done
    const outText = proc.collected.stdout?.readFrom(0).text ?? ''
    const errText = proc.collected.stderr?.readFrom(0).text ?? ''

    const sleeper = ctx.subprocess.spawn({
      argv: ['sleep', '30'],
      cwd: root,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 100,
    })
    setTimeout(() => sleeper.terminate(), 120)
    const sleepOutcome = await sleeper.done

    const term = await ctx.subprocess.spawnTerminal({
      argv: ['/bin/sh'],
      cwd: root,
      rows: 24,
      cols: 80,
      terminalType: 'xterm-256color',
      graceMs: 200,
    })
    let ptyBuf = ''
    const collectPty = (async () => {
      for await (const chunk of term.output) {
        ptyBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      }
    })()
    await term.resize(100, 30)
    await term.write('printf "PTY_OK_%s\\n" "$(stty size)"; exit 0\n')
    const ptyOutcome = await term.done
    await collectPty

    const confined = await ctx.sandbox.confine(
      ['bash', '-c', `
        printf "inside-ok" > "${root}/bwrap-ok.txt"
        cat "${root}/bwrap-ok.txt"
        mkdir -p /root/.local && printf "home-ok" > /root/.local/bwrap-home-ok.txt
        printf "\\nHOME:"
        cat /root/.local/bwrap-home-ok.txt
        rm -f /root/.local/bwrap-home-ok.txt
        printf "\\nETC:"
        touch /etc/bwrap-nope 2>&1 || true
        printf "\\nOPT:"
        test -f /opt/dsh/config/vfs-manifest.json && touch /opt/dsh/bwrap-nope 2>&1 || true
        printf "\\nDSH:"
        touch /root/.dsh/bwrap-nope 2>&1 || true
        printf "\\nATT:"
        touch /root/.dsh/attachments/bwrap-nope 2>&1 || true
      `],
      { mode: 'workspace-write', workspaceRoot: root },
    )
    const bwrapProc = ctx.subprocess.spawn({
      argv: confined.argv,
      cwd: root,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 8192 }, stderr: { maxBytes: 8192 } },
      graceMs: 200,
    })
    const bwrapOutcome = await bwrapProc.done
    const bwrapOut = (bwrapProc.collected.stdout?.readFrom(0).text ?? '') + (bwrapProc.collected.stderr?.readFrom(0).text ?? '')

    const toolsCheck = await execInVm('bash', ['-ec', `
      set -euo pipefail
      file --version >/dev/null
      git --version >/dev/null
      less --version >/dev/null
      patch --version >/dev/null
      rg --version >/dev/null
      jq --version >/dev/null
      curl --version >/dev/null
      zip -v >/dev/null
      unzip -v >/dev/null
    `])

    await execInVm('sh', ['-ec', `rm -rf ${root}`])

    return {
      sandboxMode: ctx.fs.sandboxMode,
      w1Op: w1.operation,
      readFinal,
      staleCode,
      deniedCode,
      listedNames: listed.map(e => e.name),
      listedHasVersion: Boolean(listed[0]?.version),
      watched,
      shPath,
      termEnv,
      outcome,
      outText: outText.trim(),
      errText: errText.trim(),
      sleepKilled: sleepOutcome.exitCode === null && sleepOutcome.signal !== null,
      ptyExitCode: ptyOutcome.exitCode,
      ptyHasMarker: ptyBuf.includes('PTY_OK_30 100') || ptyBuf.includes('PTY_OK_'),
      sandboxResult: {
        ok: true,
        argv0: confined.argv[0],
        enforcement: confined.enforcement,
        exitCode: bwrapOutcome.exitCode,
        workspaceWriteOk: bwrapOut.includes('inside-ok'),
        homeWriteOk: bwrapOut.includes('HOME:home-ok'),
        etcReadOnly: /ETC:.*Read-only file system/i.test(bwrapOut),
        optDshReadOnly: /OPT:.*Read-only file system/i.test(bwrapOut),
        dshReadOnly: /DSH:.*Read-only file system/i.test(bwrapOut),
        attachmentsReadOnly: /ATT:.*Read-only file system/i.test(bwrapOut),
      },
      toolsOk: toolsCheck.exitCode === 0,
    }
  } finally {
    await ctx.fiber.dispose()
  }
}
