import { resolveFonts } from './runtime-fonts.ts'
import { fetchAsset } from './fetch-asset.ts'
/**
 * Linux VM lifecycle manager for `dsh-host` (`unkernel` UP kernel in a nested Worker).
 *
 * The VM keeps its private root on ext4 and mounts the host's OPFS volumes over 9p.
 */
import { createKernelOn } from '#unkernel/core/create-kernel.ts'
import { webPlatform } from '#unkernel/web/platform.ts'
import { DIRECT_HTTP_ROUTES } from '../net/http-routes.ts'
import {
  checkSupport,
  DiskInUseError,
  opfsAvailable,
  resetDataDisk,
  type ExecResult,
  type NetSpec,
  type PipeOptions,
  type PtyOptions,
  type SupportReport,
  type WorkerKernel,
} from 'unkernel/web'
import type { WorkerEndpoint } from '#unkernel/core/worker-protocol.ts'
import type { MemoryVfs } from '#dsh-runtime/storage/memory.ts'
import { IOS_APP, resolveDistrosUrl, type ControlEvent, type DistroManifest, type ToolPackages } from '../../shared/protocol.ts'
import { linuxEnv } from '../../shared/linux-env.ts'
import { createFfmpegCommands, terminateFfmpegWorker } from '../modules/ffmpeg/index.ts'
import { closeIdleEdge } from '../modules/edge/index.ts'
import { grantCommandWrites } from './guest-paths.ts'
import { commandFiles } from '../mounted-files.ts'
import { createNodeCommands } from '../modules/edge/commands.ts'
import { createOfficeCommands, terminateOfficeWorker } from '../modules/office/index.ts'
import { createOnnxCommands, onnxGuestInit, terminateOnnxWorker } from '../modules/onnx/index.ts'
import { packageCommands, packageLaunchers } from './package-install.ts'
import { createTailscaleCommands } from './tailscale-command.ts'
import { cachedVmAsset, loadVmAsset, type VmAssetProgress } from './assets.ts'
import { DSH_ROOT, HOST_TMP, USER_HOME, WORKSPACES, type OpfsVfs } from '../opfs-vfs.ts'
import { localMounts } from '../mounts.ts'
import { mountReadOnlyVfs, mountVfs } from './vfs-9p.ts'
import { attachGuestNetwork, vmTailscaleClient } from './network-host.ts'

export const DATA_DISK_NAME = 'dsh-data'
export const DATA_DISK_VERSION = 'v1'

let memoryMiB: number | undefined

export function setVmMemoryMiB(value: number): void {
  memoryMiB = value
}

let store: OpfsVfs | undefined
let imageStore: MemoryVfs | undefined
const imageReady = Promise.withResolvers<MemoryVfs>()

export function setVmStore(vfs: OpfsVfs): void {
  store = vfs
}

export function setVmImage(vfs: MemoryVfs): void {
  imageStore = vfs
  imageReady.resolve(vfs)
}

export interface VmSupportStatus {
  readonly support: SupportReport
  readonly opfs: boolean
  readonly running: boolean
  readonly backend: 'opfs' | null
  readonly bootMs: number | null
}

export interface VmExecOutput {
  readonly exitCode: number | null
  readonly signal: number | null
  readonly stdout: string
  readonly stderr: string
}

/** Retro pixel whale, two pixels per terminal cell: N outline, B body, W/L belly, G spout. */
const WHALE = [
  '....GGG......NN.NN',
  '.....G.......NBNBN',
  '..NNNNNNN.....NBN.',
  '.NBBBBBBBNN...NBN.',
  'NBBNBBNBBBBNNNBBN.',
  'NBWWWWWBBBBBBBBN..',
  '.NLLLLLLBBBBBNN...',
  '..NNNNNNNNNNN.....',
]
const WHALE_COLORS: Readonly<Record<string, string>> = {
  N: '20;31;77', B: '77;107;254', W: '255;255;255', L: '175;215;255', G: '128;128;128',
}

/** Render pixel rows pairwise as 24-bit color half blocks, one bash `$'…'` word per terminal line. */
function halfBlockLines(pixels: readonly string[]): string[] {
  const lines: string[] = []
  for (let y = 0; y < pixels.length; y += 2) {
    let line = ''
    for (let x = 0; x < pixels[y]!.length; x++) {
      const top = WHALE_COLORS[pixels[y]![x]!]
      const bottom = WHALE_COLORS[pixels[y + 1]?.[x] ?? '.']
      if (top === undefined && bottom === undefined) line += String.raw`\e[0m `
      else if (top === undefined) line += String.raw`\e[0;38;2;${bottom}m▄`
      else if (bottom === undefined || bottom === top) line += String.raw`\e[0;38;2;${top}m${bottom === top ? '█' : '▀'}`
      else line += String.raw`\e[0;38;2;${top};48;2;${bottom}m▀`
    }
    lines.push(String.raw`$'${line}\e[0m'`)
  }
  return lines
}

const [whale0, whale1, whale2, whale3] = halfBlockLines(WHALE)

/**
 * Interactive bash setup, sourced by Alpine's `/etc/bash/bashrc` (it loads `/etc/bash/*.sh`):
 * a hostless prompt and, for the terminal's top-level shell, a whale banner with system info.
 * Disk is `df /workspaces`, whose statfs reports this origin's browser storage usage and quota
 * (`navigator.storage.estimate()`, see `vfs-9p.ts`); that covers workspaces and the Linux disk alike.
 */
const BASH_PROFILE = String.raw`PS1='\w\$ '
if [ "$SHLVL" = 1 ]; then
  _dsh_size='function h(k) { return k >= 1048576 ? sprintf("%.1fG", k / 1048576) : sprintf("%.0fM", k / 1024) }'
  printf '%s  %s\n' \
    ${whale0} "$(. /etc/os-release && printf %s "$PRETTY_NAME")" \
    ${whale1} "$(uname -s) $(uname -r) $(uname -m)" \
    ${whale2} "Memory $(awk "$_dsh_size"' /^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2 } END { printf "%s / %s", h(t - a), h(t) }' /proc/meminfo)" \
    ${whale3} "Disk $(df -k /workspaces | awk "$_dsh_size"' NR == 2 { printf "%s / %s", h($3), h($2) }')"
  echo
  unset _dsh_size
fi
`

let resumeIdleVm = false
const INIT_SCRIPT = [
  '! mountpoint -q /tmp || umount -l /tmp',
  `mkdir -m 700 -p ${linuxEnv.TMPDIR} ${linuxEnv.XDG_CACHE_HOME}`,
  'for cmd in /run/kw/bin/*; do',
  '  [ -L "$cmd" ] || continue',
  '  for dir in /usr/bin /usr/local/bin /bin; do',
  '    dest="$dir/${cmd##*/}"',
  '    [ -e "$dest" ] || [ -L "$dest" ] || ln -s /usr/bin/kwbox "$dest"',
  '  done',
  'done',
  "cat > /etc/bash/dsh.sh <<'DSH_BASH_PROFILE'",
  BASH_PROFILE + 'DSH_BASH_PROFILE',
].join('\n')

interface RunningVm {
  readonly kernel: WorkerKernel
  readonly bootProcesses: string
  readonly backend: 'opfs'
  readonly bootMs: number
  readonly dropCaches: () => Promise<void>
}

let active: RunningVm | null = null
let booting: Promise<RunningVm> | null = null
let idleStop: Promise<void> | undefined
let idleTimer: ReturnType<typeof setTimeout> | undefined
let users = 0
type RuntimeManifest = DistroManifest & { packages: ToolPackages }
let cachedBootManifest: Promise<DistroManifest> | null = null
let cachedManifest: Promise<RuntimeManifest> | null = null

function assetUrl(relativePath: string): string {
  return new URL(relativePath, self.location.href).href
}

export async function getBootManifest(): Promise<DistroManifest> {
  if (cachedBootManifest !== null) return await cachedBootManifest
  cachedBootManifest = (async () => {
    const res = await fetchAsset(assetUrl(`../vm/distro-manifest.json${self.location.search}`))
    if (!res.ok) throw new Error(`dsh-browser: failed to load distro-manifest.json (HTTP ${String(res.status)})`)
    return await res.json() as DistroManifest
  })()
  cachedBootManifest.catch(() => { cachedBootManifest = null })
  return await cachedBootManifest
}

export async function getDistroManifest(): Promise<RuntimeManifest> {
  if (cachedManifest !== null) return await cachedManifest
  cachedManifest = (async () => {
    const manifest = await getBootManifest()
    const index = await fetchAsset(resolveDistrosUrl(manifest.index, self.location.href, manifest.distrosBase), { cache: 'force-cache' })
    if (!index.ok) throw new Error(`Failed to load package index (HTTP ${index.status})`)
    return { ...manifest, packages: await index.json() as ToolPackages }
  })()
  cachedManifest.catch(() => { cachedManifest = null })
  return await cachedManifest
}

let assetLoad: Promise<{ kernel: Blob; alpine: Blob }> | undefined
type AssetReporter = (event: Extract<ControlEvent, { event: 'vm-asset' | 'vm-component' }>) => void
let reportAsset: AssetReporter = () => {}

/** Report progress only when a caller actually requests Linux. */
export function setVmAssetReporter(report: AssetReporter): void {
  reportAsset = report
}

function bootAssets(manifest: DistroManifest) {
  return [
    ['kernel', assetUrl(manifest.kernel), manifest.kernelBytes],
    ['alpine', resolveDistrosUrl(manifest.core, self.location.href, manifest.distrosBase), manifest.coreBytes],
  ] as const
}

export async function vmDownloadSize(): Promise<number> {
  if (IOS_APP) return 0
  if (assetLoad) {
    await assetLoad
    return 0
  }
  const assets = bootAssets(await getBootManifest())
  const missing = await Promise.all(assets.map(async ([, url, size]) => await cachedVmAsset(url, size) ? 0 : size))
  return missing.reduce((total, bytes) => total + bytes, 0)
}

export function prepareVmAssets() {
  assetLoad ??= getBootManifest().then(async manifest => {
    const load = async (asset: VmAssetProgress['asset'], url: string, size: number) => {
      try { return await loadVmAsset(url, asset, size, reportAsset) }
      catch (error) {
        reportAsset({ event: 'vm-asset', asset, state: 'failed', loaded: 0, total: size })
        throw error
      }
    }
    const [kernel, alpine] = await Promise.all(bootAssets(manifest).map(([asset, url, size]) => load(asset, url, size)))
    return { kernel, alpine }
  }).finally(() => { assetLoad = undefined })
  return assetLoad
}

export async function getVmStatus(): Promise<VmSupportStatus> {
  const [rawSupport, opfs] = await Promise.all([checkSupport(), opfsAvailable()])
  const support: SupportReport = opfs
    ? rawSupport
    : {
      ...rawSupport,
      ok: false,
      problems: [...rawSupport.problems, 'Origin Private File System (OPFS) SyncAccessHandle is unavailable'],
    }
  return {
    support,
    opfs,
    running: active !== null,
    backend: active?.backend ?? null,
    bootMs: active?.bootMs ?? null,
  }
}

function buildNetSpec(): NetSpec {
  return {
    kind: 'net',
    backend: {
      kind: 'dsh-routed',
      routes: DIRECT_HTTP_ROUTES,
    } as unknown as NetSpec['backend'],
  }
}

function spawnDshUnkernelWorker(): WorkerEndpoint {
  const buildQuery = new URL(import.meta.url).search
  const workerUrl = new URL(`./unkernel-worker.js${buildQuery}`, import.meta.url)
  const w = new Worker(workerUrl, { type: 'module', name: 'unkernel' })
  const detach = attachGuestNetwork(w)
  return {
    post: (msg, transfer) => { w.postMessage(msg, transfer ?? []) },
    listen(h) {
      w.addEventListener('message', (e) => { h.message(e.data) })
      w.addEventListener('messageerror', () => { h.error(new Error('a message from the kernel worker could not be read (structured clone failed)')) })
      w.addEventListener('error', (e) => {
        e.preventDefault()
        h.error(new Error(e.message || 'the kernel worker failed to start'))
      })
    },
    terminate: () => {
      detach()
      w.terminate()
    },
  }
}

async function bootOnce(): Promise<RunningVm> {
  const started = performance.now()
  const disk = store
  if (!disk) throw new Error('Shared filesystem is not ready')
  const [support, opfs] = await Promise.all([checkSupport(), opfsAvailable()])
  if (!support.ok) {
    throw new Error(
      `dsh-browser: Linux VM requires WebAssembly JSPI (Chrome/Edge 137+, Firefox 153+, Safari/iOS 27+): ${support.problems.join('; ')}`,
    )
  }
  if (!opfs) {
    throw new Error('dsh-browser: Linux VM requires Origin Private File System (OPFS) FileSystemSyncAccessHandle.')
  }
  const manifest = await getDistroManifest()
  const image = imageStore ?? await imageReady.promise
  const net = buildNetSpec()
  const RETRY_DELAYS_MS = [50, 100, 200, 300, 500] as const
  const assets = await prepareVmAssets()
  const alpineUrl = URL.createObjectURL(assets.alpine)
  let kernel!: WorkerKernel
  const fs = commandFiles(disk.promises)
  const revisionOf = () => disk.hostRevision + localMounts.revision
  let lastRevision = revisionOf()
  let dropping: Promise<void> | undefined
  const dropCaches = async (): Promise<void> => {
    while (lastRevision !== revisionOf()) {
      dropping ??= (async () => {
        const revision = revisionOf()
        const result = await kernel.exec('sh', ['-ec', 'echo 3 > /proc/sys/vm/drop_caches'], { user: 'root' })
        if (result.exitCode !== 0) throw new Error('Could not refresh shared Linux files: ' + result.stderr)
        lastRevision = revision
      })().finally(() => { dropping = undefined })
      await dropping
    }
  }
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const dshPlatform = {
          ...webPlatform(new URL('../vm/unkernel.wasm', import.meta.url)),
          spawnWorker: spawnDshUnkernelWorker,
        }
        kernel = await createKernelOn(dshPlatform, {
          worker: true,
          memoryMiB,
          cpus: 1,
          kernel: new Response(assets.kernel),
          distro: { kind: 'http', url: alpineUrl, readOnly: true },
          disks: [
            { kind: 'data', template: 'bundled', backend: 'opfs', name: DATA_DISK_NAME, version: DATA_DISK_VERSION },
          ],
          mounts: {
            '/mnt': localMounts,
            [WORKSPACES]: mountVfs(disk, WORKSPACES),
            [USER_HOME]: mountVfs(disk, USER_HOME),
            [DSH_ROOT]: { fs: mountReadOnlyVfs(image, DSH_ROOT), readOnly: true },
          },
          commands: {
            ...createNodeCommands(dropCaches),
            ...packageCommands(
              manifest.packages,
              path => resolveDistrosUrl(path, self.location.href, manifest.distrosBase),
              () => kernel,
              {
                ffmpeg: [
                  resolveDistrosUrl(manifest.ffmpeg.coreJs, self.location.href, manifest.distrosBase),
                  resolveDistrosUrl(manifest.ffmpeg.wasm, self.location.href, manifest.distrosBase),
                ],
                office: [manifest.libreoffice.wasm, manifest.libreoffice.loader, manifest.libreoffice.data, manifest.libreoffice.metadata]
                  .map(path => resolveDistrosUrl(path, self.location.href, manifest.distrosBase)),
                onnx: [resolveDistrosUrl(manifest.onnx.wasm, self.location.href, manifest.distrosBase)],
              },
              reportAsset,
            ),
            ...createFfmpegCommands({
              fs,
              dropCaches,
              getWasmUrls: () => ({
                coreJsUrl: resolveDistrosUrl(manifest.ffmpeg.coreJs, self.location.href, manifest.distrosBase),
                wasmUrl: resolveDistrosUrl(manifest.ffmpeg.wasm, self.location.href, manifest.distrosBase),
                fonts: resolveFonts(manifest.fonts, path => resolveDistrosUrl(path, self.location.href, manifest.distrosBase)),
              }),
            }),
            ...createOfficeCommands({
              fs,
              dropCaches,
            }),
            ...createOnnxCommands({
              fs,
              dropCaches,
              getWasmUrl: () => resolveDistrosUrl(manifest.onnx.wasm, self.location.href, manifest.distrosBase),
            }),
            ...createTailscaleCommands({ getClient: vmTailscaleClient }),
          },
          ...(net !== undefined ? { net } : {}),
          log: (line) => { console.info(`[unkernel] ${line}`) },
        })
        break
      } catch (err) {
        if (err instanceof DiskInUseError || (err instanceof Error && err.name === 'DiskInUseError')) {
          const delay = RETRY_DELAYS_MS[attempt]
          if (delay !== undefined) {
            await new Promise(resolve => setTimeout(resolve, delay))
            continue
          }
          throw new Error(
            'dsh-browser: workspace disk is locked by another tab; close the other DeepSeek Harness tab and retry.',
            { cause: err },
          )
        }
        throw err
      }
    }
  } catch (error) {
    URL.revokeObjectURL(alpineUrl)
    throw error
  }
  void kernel.exited.finally(() => URL.revokeObjectURL(alpineUrl)).catch(() => {})
  // Idle wakeups are part of the same Host session. Keep its private TMPDIR.
  const script = [
    resumeIdleVm ? '' : `rm -rf ${linuxEnv.TMPDIR}`,
    INIT_SCRIPT, packageLaunchers(manifest.packages), onnxGuestInit(),
    'echo /proc/[0-9]*',
  ].join('\n')
  const init = await kernel.exec('sh', ['-euc', script], { user: 'root' })
  if (init.exitCode !== 0) {
    kernel.stop()
    throw new Error(`dsh-browser: Linux VM guest mount init failed (code=${String(init.exitCode)}): ${init.stderr}`)
  }
  await kernel.mount(HOST_TMP, mountVfs(disk, HOST_TMP))
  const state: RunningVm = {
    kernel,
    bootProcesses: init.stdout.trim().split('\n').at(-1)!,
    backend: 'opfs',
    dropCaches,
    bootMs: Math.round(performance.now() - started),
  }
  resumeIdleVm = false
  active = state
  void kernel.exited.then(() => {
    if (active?.kernel === kernel) {
      active = null
    }
  })
  return state
}

// A command can leave a detached server behind. Ignore only kernel threads,
// the boot processes and this probe's own shell and kwtty parent.
const IDLE_PROBE = [
  '[ -e /proc/1/exe ] || exit 1',
  'for proc in /proc/[0-9]*; do',
  '  case "$proc" in /proc/$$|/proc/$PPID) continue ;; esac',
  '  case " $1 " in *" $proc "*) continue ;; esac',
  '  [ ! -e "$proc/exe" ] || exit 1',
  'done',
].join('\n')

function scheduleIdleStop() {
  clearTimeout(idleTimer)
  if (users === 0 && active) {
    idleTimer = setTimeout(() => { void stopIdleLinuxVm() }, IOS_APP ? 300_000 : 600_000)
  }
}

// A guest-initiated Office/FFmpeg command holds a VM reservation. A direct
// Host conversion can instead release the entire idle kernel before loading.
export async function releaseIdleRuntimes(): Promise<void> {
  if (!IOS_APP) return
  closeIdleEdge()
  await stopIdleLinuxVm()
}

async function stopIdleLinuxVm(): Promise<void> {
  if (idleStop) return idleStop
  const vm = active
  if (!vm || users || booting) return
  clearTimeout(idleTimer)
  idleStop = (async () => {
    const result = await vm.kernel.exec('sh', ['-ec', IDLE_PROBE, 'idle', vm.bootProcesses], { user: 'root', timeout: 3000 })
    if (result.exitCode !== 0 || users || active !== vm) return
    if (!await vm.kernel.sync() || users || active !== vm) return
    active = null
    resumeIdleVm = true
    await vm.kernel.stop()
  })().catch(error => {
    console.warn('Could not stop idle Linux VM', error)
  }).finally(() => {
    idleStop = undefined
    scheduleIdleStop()
  })
  return idleStop
}

function releaseVm() {
  users--
  if (!users) scheduleIdleStop()
}

/** Reserve before the first await, including startup and filesystem refresh. */
async function acquireVm(): Promise<RunningVm> {
  users++
  clearTimeout(idleTimer)
  try {
    if (idleStop) await idleStop
    if (!active) booting ??= bootOnce().finally(() => { booting = null })
    const vm = active ?? await booting!
    await vm.dropCaches()
    return vm
  } catch (error) {
    releaseVm()
    throw error
  }
}

/** Terminals, subprocesses and execa shells can all run kwbox commands. */
export async function getLinuxLauncher(writeRoots?: readonly string[]) {
  async function launch<T extends { ended: Promise<unknown> }>(
    start: (kernel: WorkerKernel, env: Record<string, string>) => Promise<T>,
  ) {
    const { kernel } = await acquireVm()
    const grant = grantCommandWrites(writeRoots)
    const release = () => { grant.release(); releaseVm() }
    try {
      const proc = await start(kernel, grant.env)
      void proc.ended.then(release, release)
      return proc
    } catch (error) {
      release()
      throw error
    }
  }
  return {
    spawn: (file: string, args: readonly string[], opts: PipeOptions) =>
      launch((kernel, env) => kernel.spawn(file, args, { ...opts, env: { ...linuxEnv, ...opts.env, ...env } })),
    spawnTerminal: (file: string, args: readonly string[], opts: PtyOptions) =>
      launch((kernel, env) => kernel.spawn(file, args, { ...opts, env: { ...linuxEnv, ...opts.env, ...env } })),
  }
}

/** Run one command inside the Linux VM over vsock (`kwtty`). */
export async function execInVm(
  file: string,
  args: readonly string[] = [],
  opts: { cwd?: string; env?: Record<string, string>; syncAfter?: boolean } = {},
): Promise<VmExecOutput> {
  const { kernel } = await acquireVm()
  const grant = grantCommandWrites()
  try {
    const res: ExecResult<string> = await kernel.exec(file, args, {
      cwd: opts.cwd,
      env: { HOME: '/root', ...linuxEnv, ...opts.env, ...grant.env },
      user: 'root',
    })
    if (opts.syncAfter) await Promise.all([kernel.sync(), store?.flush()])
    return { exitCode: res.exitCode, signal: res.signal, stdout: res.stdout, stderr: res.stderr }
  } finally {
    grant.release()
    releaseVm()
  }
}

/** Flush ext4 dirty pages to OPFS if the Linux VM is currently running (no-op if not yet booted). */
export async function syncLinuxVmIfRunning(): Promise<void> {
  if (active === null) return
  try {
    await active.kernel.sync()
  } catch {
    // Best-effort sync.
  }
}

/** Flush durable ext4 writes and stop the Linux VM, releasing its OPFS SyncAccessHandle lock. */
export async function stopLinuxVm(): Promise<void> {
  if (idleStop) await idleStop
  clearTimeout(idleTimer)
  resumeIdleVm = false
  const pending = booting
  if (pending !== null) {
    try { await pending } catch { /* boot already failed */ }
  }
  await Promise.all([terminateFfmpegWorker(), terminateOfficeWorker(), terminateOnnxWorker()])
  const current = active
  if (current === null) return
  active = null
  try {
    await current.kernel.sync()
  } catch {
    // Best-effort sync before stopping.
  }
  current.kernel.stop()
  await current.kernel.exited
}

/** Stop any running VM and wipe its persistent OPFS `/data` disk. */
export async function resetLinuxVmData(): Promise<void> {
  await stopLinuxVm()
  await resetDataDisk({ name: DATA_DISK_NAME, version: DATA_DISK_VERSION, backend: 'opfs' })
}
