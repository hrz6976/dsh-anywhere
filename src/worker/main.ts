/**
 * Dedicated host Worker for the dsh-browser PWA.
 *
 * Mirrors upstream `webworker-runtime/src/worker.ts` and adds:
 * 1. Language polyfills and Node-shim fixes the packed `web` profile needs on every engine.
 * 2. A durable OPFS / IndexedDB write-behind mirror with pre-boot hydration of `MemoryVfs`.
 * 3. A private control port (`dsh-browser-ctrl`) for storage, workspace I/O and account-bridge
 *    events, so upstream's WorkerTunnel stays untouched.
 * 4. The DeepSeek Account bridge (relay + loopback callback rewrite), see `account-bridge.ts`.
 */
import '../shared/polyfills.ts'
import { createWorkerHost, type WorkerHost } from '#dsh-runtime/worker-host.ts'
import '#dsh-runtime/node/builtin_modules/implemented/buffer.ts'
import { alsCausality, runAtAsyncContextRoot } from '#dsh-runtime/node/builtin_modules/implemented/async_hooks.ts'
import { installAsyncContextHooks } from '#dsh-runtime/polyfill/async-context/async-context-hooks.ts'
import { createNodeBuiltins, REPLACED_PREFIXES } from '#dsh-runtime/node/builtins.ts'
import { whenRequestListener } from '#dsh-runtime/node/builtin_modules/implemented/http.ts'
import { installTimerGlobals } from '#dsh-runtime/node/globals/timers.ts'
import { installProcessGlobal } from '#dsh-runtime/node/globals/process.ts'
import { installCryptoGlobals } from '#dsh-runtime/node/globals/crypto.ts'
import { isShellStartFrame } from '#dsh-runtime/shell/process/protocol.ts'
import { runShellProcess } from '#dsh-runtime/shell/process/host.ts'
import { type ControlEvent, type ControlHandshake, type ControlRequest, type ControlResponse, resolveRelayBase } from '../shared/protocol.ts'
import { configureAccountBridge, deliverOAuthCallback, installAccountRelayFetch, rewriteTunnelFrame } from './account-bridge.ts'
import { isCorsProxyEnabled, loadCorsProxyState, resetCorsProxyState, setCorsProxyState } from './cors-proxy.ts'
import { extendNodeBuiltins, patchBufferBase64Url, patchNumericOpenFlags } from './node-patches.ts'
import { createDurableMirror, type DurableVfsMirror } from './opfs-mirror.ts'
import { setDefaultGitCorsProxy } from './shell/commands/git.ts'
import { execInVm, getGuestFsClient, getLinuxVm, getVmStatus, resetLinuxVmData, stopLinuxVm } from './vm/boot.ts'
import { GuestFsError } from './vm/fs-client.ts'
import { clearGuestSyncCallLog, getGuestSyncCallLog, getRoutedNodeFsModules } from './vm/node-fs-router.ts'
import { createWorkspaceOps } from './workspace-ops.ts'

// Before the timer globals, so the wrappers close over the patched platform.
installAsyncContextHooks()
installTimerGlobals()
installCryptoGlobals()
patchBufferBase64Url()
patchNumericOpenFlags()
installAccountRelayFetch()
// The shell's `git` reaches git hosts through the relay's smart-HTTP proxy.
const relayBase = resolveRelayBase(self.location.origin)
setDefaultGitCorsProxy(relayBase === '' ? null : `${relayBase}/git`)

let host: WorkerHost | undefined
let controlPort: MessagePort | undefined
function reportBoot(phase: Extract<ControlEvent, { event: 'boot' }>['phase'], bytes?: number): void {
  controlPort?.postMessage({ event: 'boot', phase, bytes } satisfies ControlEvent)
}
let shellRole = false
const pending: unknown[] = []
// Lazy: shell child Workers load this same bundle and must not probe storage.
let mirrorPromise: Promise<DurableVfsMirror> | undefined
const mirrorReady = (): Promise<DurableVfsMirror> => (mirrorPromise ??= createDurableMirror())

function requireVfs() {
  const vfs = host?.vfs
  if (vfs === undefined) throw new Error('dsh-browser: the workspace is still booting')
  return vfs
}

async function runVmFsProbe(_opts?: { mode?: 'full' | 'bench' }) {
  const tSpawn = performance.now()
  const fs = await getGuestFsClient()
  const spawnMs = Math.round(performance.now() - tSpawn)
  const ping = await fs.ping()

  const root = '/workspaces/default/fsd-probe'
  await fs.rm(root, { recursive: true, force: true })
  await fs.mkdir(root, { recursive: true })

  // 1. resolve (missing leaf + existing dir)
  const resMissing = await fs.resolve('sub/new.txt', root)

  // 2. writeAtomic createIfAbsent + duplicate rejection
  const bin = new Uint8Array([0, 1, 2, 127, 128, 255, 10])
  const w1 = await fs.writeAtomic(`${root}/bin.dat`, bin, {
    expectedKind: 'createIfAbsent',
    allowedRoots: [root],
  })
  let dupCode: string | null = null
  try {
    await fs.writeAtomic(`${root}/bin.dat`, bin, { expectedKind: 'createIfAbsent', allowedRoots: [root] })
  } catch (e) {
    dupCode = e instanceof GuestFsError ? e.code : String(e)
  }

  // 3. read full + range
  const rFull = await fs.read(`${root}/bin.dat`)
  const rRange = await fs.read(`${root}/bin.dat`, { offset: 2, length: 3 })

  // 4. version-guarded update + stale rejection
  const w2 = await fs.writeAtomic(`${root}/bin.dat`, new TextEncoder().encode('v2'), {
    expectedKind: 'replaceIfVersion',
    expectedVersion: w1.stat.version,
    allowedRoots: [root],
  })
  let staleCode: string | null = null
  try {
    await fs.writeAtomic(`${root}/bin.dat`, new TextEncoder().encode('v3'), {
      expectedKind: 'replaceIfVersion',
      expectedVersion: w1.stat.version,
      allowedRoots: [root],
    })
  } catch (e) {
    staleCode = e instanceof GuestFsError ? e.code : String(e)
  }

  // 5. openat2 confinement checks (outside root, read-only, symlink parent escape, symlink leaf escape)
  const deny = async (fn: () => Promise<unknown>): Promise<string | null> => {
    try { await fn(); return null } catch (e) { return e instanceof GuestFsError ? e.code : String(e) }
  }
  await execInVm('sh', ['-ec', `ln -sfn /etc ${root}/esc_dir && ln -sfn /etc/hosts ${root}/esc_file`])
  const deniedOutside = await deny(() => fs.writeAtomic('/tmp/dsh-guest/outside.txt', new Uint8Array([1]), { allowedRoots: [root] }))
  const deniedReadOnly = await deny(() => fs.writeAtomic(`${root}/ro.txt`, new Uint8Array([1]), { allowedRoots: [] }))
  const deniedSymlinkParent = await deny(() => fs.writeAtomic(`${root}/esc_dir/pwned`, new Uint8Array([1]), { allowedRoots: [root] }))
  const deniedSymlinkLeaf = await deny(() => fs.writeAtomic(`${root}/esc_file`, new Uint8Array([1]), { allowedRoots: [root] }))

  // 6. copyFile, link, rename, mkdtemp, unlink version check
  await fs.copyFile(`${root}/bin.dat`, `${root}/bin.copy`)
  await fs.link(`${root}/bin.copy`, `${root}/bin.link`)
  const copyText = new TextDecoder().decode((await fs.read(`${root}/bin.link`)).bytes)
  const tmpDir = await fs.mkdtemp('/tmp/dsh-guest/probe-')
  await fs.rename(`${root}/bin.link`, `${root}/bin.renamed`)
  await fs.unlink(`${root}/bin.renamed`, { expectedVersion: w2.stat.version, allowedRoots: [root] }).catch(async () => {
    const st = await fs.stat(`${root}/bin.renamed`)
    if (st) await fs.unlink(`${root}/bin.renamed`, { expectedVersion: st.version, allowedRoots: [root] })
  })
  await fs.rm(tmpDir, { recursive: true, force: true })

  // 7. inotify push delivery when guest bash mutates a watched directory
  const watchDir = `${root}/watch-dir`
  await fs.mkdir(watchDir, { recursive: true })
  const events: Array<{ mask: number; name?: string }> = []
  let notifyHit: (() => void) | null = null
  const sawEvent = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 5000)
    notifyHit = () => { clearTimeout(timer); resolve(true) }
  })
  const unwatch = await fs.watch(watchDir, (ev) => {
    events.push(ev)
    if (ev.name === 'touched.txt') notifyHit?.()
  })
  await execInVm('sh', ['-ec', `printf "hi" > ${watchDir}/touched.txt`])
  const watchDelivered = await sawEvent
  await unwatch()

  // 8. Benchmarks: 1-entry & 100-entry list (idle vs. CPU-busy guest)
  const dir1 = `${root}/dir1`
  const dir100 = `${root}/dir100`
  await execInVm('sh', [
    '-ec',
    `mkdir -p ${dir1} ${dir100} && printf x > ${dir1}/only.txt && i=0; while [ $i -lt 100 ]; do printf "file-%03d" $i > ${dir100}/f$(printf "%03d" $i).txt; i=$((i+1)); done`,
  ])

  const measure = async (fn: () => Promise<unknown>, rounds: number) => {
    const samples: number[] = []
    for (let i = 0; i < rounds; i++) {
      const t0 = performance.now()
      await fn()
      samples.push(performance.now() - t0)
    }
    samples.sort((a, b) => a - b)
    const p50 = samples[Math.floor(samples.length * 0.5)]!
    const p99 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.99))]!
    return { p50: Number(p50.toFixed(2)), p99: Number(p99.toFixed(2)) }
  }

  const list1 = await fs.list(dir1)
  const list100 = await fs.list(dir100)
  const idle1 = await measure(() => fs.list(dir1), 20)
  const idle100 = await measure(() => fs.list(dir100), 20)

  // Start a guest CPU busy loop in background while measuring RPC latency.
  const { kernel } = await getLinuxVm()
  const busy = await kernel.spawn('sh', ['-c', 'i=0; while [ $i -lt 2000000 ]; do i=$((i+1)); done'], { pty: false, user: 'root' })
  void busy.stdout.cancel().catch(() => {})
  void busy.stderr.cancel().catch(() => {})
  const busy1 = await measure(() => fs.list(dir1), 15)
  const busy100 = await measure(() => fs.list(dir100), 15)
  busy.kill('SIGKILL')
  await busy.ended.catch(() => {})

  await fs.rm(root, { recursive: true, force: true })

  return {
    spawnMs,
    ping,
    resMissing,
    w1Op: w1.operation,
    w2Op: w2.operation,
    dupCode,
    staleCode,
    rFullBytes: Array.from(rFull.bytes),
    rRangeBytes: Array.from(rRange.bytes),
    deniedOutside,
    deniedReadOnly,
    deniedSymlinkParent,
    deniedSymlinkLeaf,
    copyText,
    watchDelivered,
    watchEventsCount: events.length,
    list1Count: list1.length,
    list100Count: list100.length,
    list100First: list100[0]?.name ?? null,
    list100Last: list100.at(-1)?.name ?? null,
    list100HasVersion: Boolean(list100[0]?.stat?.version),
    bench: { idle1, idle100, busy1, busy100 },
  }
}

async function runVmNodeFsProbe() {
  const { fsModule, fsPromisesModule } = getRoutedNodeFsModules()
  const fsp = fsPromisesModule as {
    mkdir(p: string, o?: { recursive?: boolean }): Promise<string | undefined>
    mkdtemp(p: string): Promise<string>
    writeFile(p: string, d: string | Uint8Array, o?: { flag?: string }): Promise<void>
    readFile(p: string, o?: BufferEncoding): Promise<string | Uint8Array>
    stat(p: string, o?: { bigint?: boolean }): Promise<{ isFile(): boolean; isDirectory(): boolean; ino: number | bigint; mtimeNs?: bigint; size: number | bigint }>
    lstat(p: string): Promise<{ isSymbolicLink(): boolean }>
    readdir(p: string, o?: { withFileTypes?: boolean }): Promise<Array<{ name: string; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }>>
    opendir(p: string): Promise<{ read(): Promise<{ name: string } | null>; close(): Promise<void> }>
    copyFile(s: string, d: string): Promise<void>
    rename(s: string, d: string): Promise<void>
    link(s: string, d: string): Promise<void>
    open(p: string, flags?: string | number, mode?: number): Promise<{ write(d: string): Promise<{ bytesWritten: number }>; stat(o?: { bigint?: boolean }): Promise<{ size: number | bigint }>; close(): Promise<void> }>
    realpath(p: string): Promise<string>
    rm(p: string, o?: { recursive?: boolean; force?: boolean }): Promise<void>
  }
  const fsSync = fsModule as {
    constants: Record<string, number>
    existsSync(p: string): boolean
    realpathSync: ((p: string) => string) & { native: (p: string) => string }
    createReadStream(p: string, o?: { start?: number; end?: number; encoding?: BufferEncoding }): AsyncIterable<string | Uint8Array>
  }

  const root = '/workspaces/default/nodefs-probe'
  await fsp.rm(root, { recursive: true, force: true })
  await fsp.mkdir(root, { recursive: true })

  // 1. writeFile, readFile, BigInt stat, realpath
  await fsp.writeFile(`${root}/hello.txt`, '0123456789abcdef')
  const text = await fsp.readFile(`${root}/hello.txt`, 'utf8') as string
  const biStat = await fsp.stat(`${root}/hello.txt`, { bigint: true })
  const real = await fsp.realpath(`${root}/hello.txt`)

  // 2. createReadStream with byte range
  let streamed = ''
  for await (const chunk of fsSync.createReadStream(`${root}/hello.txt`, { start: 4, end: 9, encoding: 'utf8' })) {
    streamed += String(chunk)
  }

  // 3. symlink + readdir(withFileTypes) + opendir
  await execInVm('sh', ['-ec', `ln -sf hello.txt ${root}/sym.txt`])
  const lstatSym = await fsp.lstat(`${root}/sym.txt`)
  const dirents = await fsp.readdir(root, { withFileTypes: true })
  const dirHandle = await fsp.opendir(root)
  const opendirNames: string[] = []
  for (let d = await dirHandle.read(); d !== null; d = await dirHandle.read()) opendirNames.push(d.name)
  await dirHandle.close()

  // 4. open with numeric O_CREAT | O_EXCL | O_WRONLY (attachment-local staging pattern)
  const flags = (fsSync.constants.O_CREAT ?? 64) | (fsSync.constants.O_EXCL ?? 128) | (fsSync.constants.O_WRONLY ?? 1)
  const fh = await fsp.open(`${root}/staged.txt`, flags, 0o600)
  await fh.write('staged-body')
  const fhStat = await fh.stat({ bigint: true })
  await fh.close()
  let exclCode: string | null = null
  try {
    await fsp.open(`${root}/staged.txt`, flags, 0o600)
  } catch (e) {
    exclCode = (e as { code?: string }).code ?? String(e)
  }

  // 5. copyFile across stores (guest -> host MemoryVfs -> guest) & EXDEV on cross-store rename/link
  const hostCopy = '/dsh/tmp/nodefs-cross-copy.txt'
  await fsp.copyFile(`${root}/staged.txt`, hostCopy)
  const hostRead = await fsp.readFile(hostCopy, 'utf8') as string
  let renameExdev: string | null = null
  try {
    await fsp.rename(`${root}/staged.txt`, '/dsh/tmp/should-exdev.txt')
  } catch (e) {
    renameExdev = (e as { code?: string }).code ?? String(e)
  }
  let linkExdev: string | null = null
  try {
    await fsp.link(`${root}/staged.txt`, '/dsh/tmp/should-exdev-link.txt')
  } catch (e) {
    linkExdev = (e as { code?: string }).code ?? String(e)
  }
  await fsp.rm(hostCopy, { force: true })

  // 6. mkdtemp under /tmp/dsh-guest
  const guestTmp = await fsp.mkdtemp('/tmp/dsh-guest/nodefs-')
  await fsp.rm(guestTmp, { recursive: true, force: true })

  // 7. Sync-call logger catches sync probes on guest roots (and realpathSync.native exists)
  clearGuestSyncCallLog()
  fsSync.existsSync(`${root}/hello.txt`)
  const hasNativeRealpathSync = typeof fsSync.realpathSync.native === 'function'
  try { fsSync.realpathSync.native(`${root}/hello.txt`) } catch { /* expected on MemoryVfs */ }
  const syncCalls = getGuestSyncCallLog()

  await fsp.rm(root, { recursive: true, force: true })

  return {
    text,
    real,
    streamed,
    biIsBigInt: typeof biStat.ino === 'bigint' && typeof biStat.mtimeNs === 'bigint' && biStat.size === 16n,
    isSym: lstatSym.isSymbolicLink(),
    direntSummary: dirents.map(d => ({ name: d.name, f: d.isFile(), s: d.isSymbolicLink() })),
    opendirNames,
    fhSize: Number(fhStat.size),
    exclCode,
    hostRead,
    renameExdev,
    linkExdev,
    guestTmpPrefixOk: guestTmp.startsWith('/tmp/dsh-guest/nodefs-'),
    hasNativeRealpathSync,
    loggedOps: syncCalls.map(c => c.op),
  }
}

async function runVmRuntimeProbe() {
  const modules = host?.modules
  if (modules === undefined) throw new Error('dsh-browser: host modules not ready')

  const { Context } = await modules.internal.import('@deepseek-ai/cordis') as {
    Context: new () => {
      plugin(p: unknown, config?: unknown): Promise<{ dispose(): Promise<void> }>
      fiber: { dispose(): Promise<void> }
      provide(name: string): void
      set(name: string, value: unknown): void
      fs: {
        sandboxMode?: string
        resolve(p: string, o?: { cwd?: string }): Promise<{ targetKey: string; displayPath: string }>
        writeText(t: unknown, c: string, e?: unknown, s?: AbortSignal, p?: unknown): Promise<{ operation: string; version: string; before: string | null; after: string }>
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
    LinuxFileSystem: unknown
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
  await ctx.plugin(runtimeMod.LinuxFileSystem, { cwd: root })
  await ctx.plugin(runtimeMod.LinuxSubprocessRuntime)
  await ctx.plugin(runtimeMod.LinuxSandboxProvider)

  try {
    await execInVm('sh', ['-ec', `rm -rf ${root} && mkdir -p ${root}`])

    // 1. LinuxFileSystem: writeText, readText, editText, patchText, stale guard, sandbox denial, listDir, watch
    const target = await ctx.fs.resolve('app.txt')
    const w1 = await ctx.fs.writeText(target, 'line1\nline2\nline3\n', { kind: 'createIfAbsent' })
    const edited = await ctx.fs.editText(target, { oldString: 'line2', newString: 'LINE_TWO', replaceAll: false }, { version: w1.version })
    const parsed = parsePatch('*** Begin Patch\n*** Update File: app.txt\n@@\n line1\n-LINE_TWO\n+PATCHED_TWO\n line3\n*** End Patch')
    const patched = await ctx.fs.patchText(target, parsed[0]!.hunks!, { version: edited.version })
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
      await ctx.fs.writeText(outside, 'nope')
    } catch (e) {
      deniedCode = (e as { code?: string }).code ?? String(e)
    }

    const dirTarget = await ctx.fs.resolve(root)
    const listed = await ctx.fs.listDir(dirTarget)

    // Watch via ctx.fs.watch + guest bash mutation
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

    // 2. LinuxSubprocessRuntime: resolveExecutable, terminalEnvironment, spawn (pipes + collected + terminate)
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

    // Spawn + cancel via terminate()
    const sleeper = ctx.subprocess.spawn({
      argv: ['sleep', '30'],
      cwd: root,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 100,
    })
    setTimeout(() => sleeper.terminate(), 120)
    const sleepOutcome = await sleeper.done

    // 3. LinuxSubprocessRuntime: raw PTY (spawnTerminal + write + resize + exit)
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

    // 4. LinuxSandboxProvider: verify full bwrap confinement (writable workspace, RO /etc & /dsh/home/attachments)
    const confined = await ctx.sandbox.confine(
      ['bash', '-c', `
        printf "inside-ok" > "${root}/bwrap-ok.txt"
        cat "${root}/bwrap-ok.txt"
        printf "\\nETC:"
        touch /etc/bwrap-nope 2>&1 || true
        printf "\\nATT:"
        touch /dsh/home/attachments/bwrap-nope 2>&1 || true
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

    // 5. Pre-baked agent CLI & Python office/data tools inside the Alpine EROFS image
    const toolsCheck = await execInVm('bash', ['-ec', `
      set -euo pipefail
      git --version >/dev/null
      rg --version >/dev/null
      jq --version >/dev/null
      curl --version >/dev/null
      zip -v >/dev/null
      unzip -v >/dev/null
      pdftotext -v >/dev/null 2>&1 || true
      python3 -c "import numpy as np, openpyxl, docx, pptx, pypdf, pandas, matplotlib, seaborn; print('TOOLS_OK', int(np.arange(5).sum()))"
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
        etcReadOnly: /ETC:.*Read-only file system/i.test(bwrapOut),
        attachmentsReadOnly: /ATT:.*Read-only file system/i.test(bwrapOut),
      },
      toolsOk: toolsCheck.exitCode === 0 && toolsCheck.stdout.includes('TOOLS_OK 10'),
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

async function handleControl(req: ControlRequest): Promise<unknown> {
  const mirror = await mirrorReady()
  const ops = createWorkspaceOps(requireVfs, mirror)
  switch (req.op) {
    case 'flush':
      await mirror.flush()
      return { flushed: true, backend: mirror.backend }
    case 'storageStatus':
      return { backend: mirror.backend, usage: host?.vfs === undefined ? null : ops.persistedUsage() }
    case 'resetStorage':
      resetCorsProxyState()
      await resetLinuxVmData()
      await mirror.clear()
      return { reset: true, backend: mirror.backend }
    case 'vmStatus':
      return await getVmStatus()
    case 'vmExec': {
      const { file, args, cwd, env, syncAfter } = req.payload as {
        file: string
        args?: string[]
        cwd?: string
        env?: Record<string, string>
        syncAfter?: boolean
      }
      return await execInVm(file, args, { cwd, env, syncAfter })
    }
    case 'vmStop':
      await stopLinuxVm()
      return { stopped: true }
    case 'vmFsProbe':
      return await runVmFsProbe(req.payload as { mode?: 'full' | 'bench' } | undefined)
    case 'vmNodeFsProbe':
      return await runVmNodeFsProbe()
    case 'vmRuntimeProbe':
      return await runVmRuntimeProbe()
    case 'vmSyncCallLog':
      return { calls: getGuestSyncCallLog() }
    case 'getCorsProxy':
      return isCorsProxyEnabled((req.payload as { provider: string }).provider)
    case 'setCorsProxy': {
      const { provider, enabled, baseURL } = req.payload as { provider: string; enabled: boolean; baseURL?: string | null }
      const active = setCorsProxyState(requireVfs(), provider, enabled, baseURL)
      await mirror.flush()
      return { enabled: active }
    }
    case 'writeFile':
      return await ops.writeFile(req.payload as Parameters<typeof ops.writeFile>[0])
    case 'readFile':
      return ops.readFile((req.payload as { path: string }).path)
    case 'exportDirectory':
      return { files: ops.exportDirectory((req.payload as { dir?: string } | undefined)?.dir) }
    case 'importFiles': {
      const { files, dir } = req.payload as { files: Parameters<typeof ops.importFiles>[0]; dir?: string }
      return await ops.importFiles(files, dir)
    }
    case 'oauthCallback':
      return { status: await deliverOAuthCallback((req.payload as { href: string }).href, await whenRequestListener()) }
    default:
      throw new Error(`dsh-browser: unknown control op "${req.op}"`)
  }
}

function attachControlPort(port: MessagePort): void {
  port.addEventListener('message', (event: MessageEvent<ControlRequest>) => {
    const req = event.data
    if (typeof req?.id !== 'number') return
    handleControl(req).then(
      (result) => { port.postMessage({ id: req.id, ok: true, result } satisfies ControlResponse) },
      (error: unknown) => {
        port.postMessage({ id: req.id, ok: false, error: error instanceof Error ? error.message : String(error) } satisfies ControlResponse)
      },
    )
  })
  port.start()
}

function isControlHandshake(data: unknown): data is ControlHandshake {
  return data !== null && typeof data === 'object'
    && (data as Partial<ControlHandshake>).t === 'dsh-browser-ctrl'
    && (data as Partial<ControlHandshake>).port instanceof MessagePort
}

function startHost(image: string, overlays: string[]): void {
  reportBoot('storage')
  // Requests that arrive while the storage backend is probed queue in `pending`.
  void mirrorReady().then((mirror) => {
    let bytes = 0
    let lastReport = 0
    reportBoot('download', 0)
    const created = createWorkerHost({
      staticModules: extendNodeBuiltins(createNodeBuiltins()),
      staticModulePrefixes: REPLACED_PREFIXES,
      requestListener: whenRequestListener,
      alsCausality,
      image,
      imageStream: new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength
          const now = performance.now()
          if (now - lastReport >= 80) {
            reportBoot('download', bytes)
            lastReport = now
          }
          controller.enqueue(chunk)
        },
        flush() {
          reportBoot('download', bytes)
          reportBoot('unpack')
        },
      }),
      overlays,
      sink: mirror.sink,
      hydrate: async (vfs, root) => {
        reportBoot('restore')
        const stats = await mirror.hydrate(vfs, root)
        loadCorsProxyState(vfs, root)
        // The terminal resolves its shell as an executable file; the Worker shell answers to both.
        for (const shell of ['/bin/bash', '/bin/sh']) {
          if (!vfs.existsSync(shell)) vfs.seed(shell, new Uint8Array(), { mode: 0o755 })
        }
        console.info(`dsh-browser: hydrated VFS from ${mirror.backend} (files=${String(stats.files)}, dirs=${String(stats.directories)}, seededWorkspace=${String(stats.seededDefaultWorkspace)})`)
        reportBoot('host')
      },
    })
    host = created
    for (const queued of pending) {
      runAtAsyncContextRoot(() => { created.handleMessage(queued) })
    }
    pending.length = 0
    return created.start()
  }).catch((error: unknown) => {
    controlPort?.postMessage({ event: 'boot-error', message: String(error) } satisfies ControlEvent)
  })
}

self.addEventListener('message', (event: MessageEvent) => {
  const data = event.data as Record<string, unknown> | null

  // A worker started by the host's shell runs one command and closes.
  if (host === undefined && isShellStartFrame(data)) {
    shellRole = true
    installProcessGlobal({ cwd: data.cwd, env: data.env })
    runShellProcess(data, self)
    return
  }

  if (isControlHandshake(data)) {
    const { port, config } = data
    controlPort = port
    configureAccountBridge(config, (evt: ControlEvent) => { port.postMessage(evt) })
    attachControlPort(port)
    return
  }

  if (host === undefined && data !== null && typeof data === 'object' && data.t === 'init') {
    if (typeof data.image !== 'string') throw new Error('webworker: init frame needs a string image url')
    if (!Array.isArray(data.overlays) || data.overlays.some(overlay => typeof overlay !== 'string')) {
      throw new Error('webworker: init frame needs an array of string overlay urls')
    }
    startHost(data.image, data.overlays as string[])
    return
  }

  const frame = rewriteTunnelFrame(event.data)
  if (host === undefined) {
    // A shell-role worker's later frames belong to runShellProcess's own listener.
    if (shellRole) return
    pending.push(frame)
    return
  }
  const ready = host
  // A tunnel request belongs to no boundary: dispatch it at the context root.
  runAtAsyncContextRoot(() => { ready.handleMessage(frame) })
})
