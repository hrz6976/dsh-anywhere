/**
 * Linux VM lifecycle manager for `dsh-host` (`unkernel` UP kernel in a nested Worker).
 *
 * Boots the stripped single-core UP `unkernel.wasm` against the Alpine `.erofs` distro image and
 * an OPFS-backed ext4 `/data` disk, then bind-mounts the three canonical guest roots so `realpath`
 * stays identical across the host and guest. OPFS is the sole supported storage backend.
 */
import {
  checkSupport,
  createKernel,
  DiskInUseError,
  opfsAvailable,
  resetDataDisk,
  type ExecResult,
  type NetSpec,
  type SupportReport,
  type WorkerKernel,
} from 'unkernel/web'
import { resolveDistrosUrl, type DistroManifest, type ToolPackages } from '../../shared/protocol.ts'
import { createFfmpegCommands, terminateFfmpegWorker } from '../modules/ffmpeg/index.ts'
import { createOfficeCommands, terminateOfficeWorker } from '../modules/office/index.ts'
import { packageCommands, packageLaunchers } from './package-install.ts'
import { getEffectiveWispUrl } from '../wisp-fetch.ts'
import { loadVmAsset, type VmAssetProgress } from './assets.ts'
import { GuestFsClient } from './fs-client.ts'

export const DATA_DISK_NAME = 'dsh-data'
export const DATA_DISK_VERSION = 'v1'

let memoryMiB: number | undefined

export function setVmMemoryMiB(value: number): void {
  memoryMiB = value
}

/** Canonical bind-mounted directories backed by persistent ext4 `/data`. */
export const GUEST_ROOTS = {
  workspaces: '/workspaces',
  attachments: '/dsh/home/attachments',
  tmp: '/tmp/dsh-guest',
} as const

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

const DEFAULT_README = [
  '# DeepSeek Harness Browser Workspace',
  '',
  'This workspace (`/workspaces/default`) lives on a persistent Linux ext4 disk in your browser\'s private storage (OPFS).',
  '',
  '- Add an API key in **Settings → Models** to start chatting with DeepSeek.',
  '- Right-click a folder in the Files panel to upload files or download it as a ZIP.',
  '- Files you create or edit here survive reloads and Home Screen restarts.',
  '',
].join('\n')

const INIT_SCRIPT = [
  'mkdir -p /data/workspaces/default /data/home /data/attachments /data/tmp',
  `if [ ! -e /data/workspaces/.dsh-seeded ]; then`,
  `  if [ ! -e /data/workspaces/default/README.md ]; then`,
  `    cat <<'DSH_README_EOF' > /data/workspaces/default/README.md`,
  DEFAULT_README.trimEnd(),
  'DSH_README_EOF',
  '  fi',
  '  touch /data/workspaces/.dsh-seeded',
  'fi',
  `mkdir -p ${GUEST_ROOTS.workspaces} ${GUEST_ROOTS.attachments} ${GUEST_ROOTS.tmp}`,
  `mountpoint -q ${GUEST_ROOTS.workspaces} || mount --bind /data/workspaces ${GUEST_ROOTS.workspaces}`,
  `mountpoint -q ${GUEST_ROOTS.attachments} || mount --bind /data/attachments ${GUEST_ROOTS.attachments}`,
  `mountpoint -q ${GUEST_ROOTS.tmp} || mount --bind /data/tmp ${GUEST_ROOTS.tmp}`,
  'for cmd in /run/kw/bin/*; do',
  '  [ -L "$cmd" ] || continue',
  '  for dir in /usr/bin /usr/local/bin /bin; do',
  '    dest="$dir/${cmd##*/}"',
  '    [ -e "$dest" ] || [ -L "$dest" ] || ln -s /usr/bin/kwbox "$dest"',
  '  done',
  'done',
].join('\n')

interface RunningVm {
  readonly kernel: WorkerKernel
  readonly backend: 'opfs'
  readonly bootMs: number
}

let active: RunningVm | null = null
let booting: Promise<RunningVm> | null = null
let fsClient: GuestFsClient | null = null
let fsClientStarting: Promise<GuestFsClient> | null = null
type RuntimeManifest = DistroManifest & { packages: ToolPackages }
let cachedBootManifest: Promise<DistroManifest> | null = null
let cachedManifest: Promise<RuntimeManifest> | null = null

function assetUrl(relativePath: string): string {
  return new URL(relativePath, self.location.href).href
}

export async function getBootManifest(): Promise<DistroManifest> {
  if (cachedBootManifest !== null) return await cachedBootManifest
  cachedBootManifest = (async () => {
    const res = await fetch(assetUrl('../vm/distro-manifest.json'))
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
    const index = await fetch(resolveDistrosUrl(manifest.index, self.location.href, manifest.distrosBase), { cache: 'force-cache' })
    if (!index.ok) throw new Error(`Failed to load package index (HTTP ${index.status})`)
    return { ...manifest, packages: await index.json() as ToolPackages }
  })()
  cachedManifest.catch(() => { cachedManifest = null })
  return await cachedManifest
}

let assetLoad: Promise<{ kernel: Blob; alpine: Blob }> | undefined
let reportAsset: (event: VmAssetProgress) => void = () => {}

export function preloadVmAssets(report: (event: VmAssetProgress) => void) {
  reportAsset = report
  return prepareVmAssets()
}

function prepareVmAssets() {
  assetLoad ??= getBootManifest().then(async manifest => {
    const load = async (asset: VmAssetProgress['asset'], url: string, size: number) => {
      try { return await loadVmAsset(url, asset, size, reportAsset) }
      catch (error) {
        reportAsset({ event: 'vm-asset', asset, state: 'failed', loaded: 0, total: size })
        throw error
      }
    }
    const [kernel, alpine] = await Promise.all([
      load('kernel', assetUrl(manifest.kernel), manifest.kernelBytes),
      load('alpine', resolveDistrosUrl(manifest.core, self.location.href, manifest.distrosBase), manifest.coreBytes),
    ])
    return { kernel, alpine }
  }).catch((error: unknown) => { assetLoad = undefined; throw error })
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

function buildNetSpec(): NetSpec | undefined {
  const wispUrl = getEffectiveWispUrl()
  if (wispUrl === '') return undefined
  return {
    kind: 'net',
    backend: {
      kind: 'wisp',
      servers: [wispUrl],
      routes: {
        'registry.npmjs.org': 'https://registry.npmjs.org',
        'pypi.org': 'https://pypi.org',
      },
    },
  }
}

async function bootOnce(): Promise<RunningVm> {
  const started = performance.now()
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
  const net = buildNetSpec()
  const RETRY_DELAYS_MS = [50, 100, 200, 300, 500] as const
  const assets = await prepareVmAssets()
  const alpineUrl = URL.createObjectURL(assets.alpine)
  let kernel!: WorkerKernel
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        kernel = await createKernel({
          worker: true,
          memoryMiB,
          cpus: 1,
          kernel: new Response(assets.kernel),
          distro: { kind: 'http', url: alpineUrl, readOnly: true },
          disks: [
            { kind: 'data', template: 'bundled', backend: 'opfs', name: DATA_DISK_NAME, version: DATA_DISK_VERSION },
          ],
          commands: {
            ...packageCommands(manifest.packages, path => resolveDistrosUrl(path, self.location.href, manifest.distrosBase), () => kernel),
            ...createFfmpegCommands({
              getFsClient: getGuestFsClient,
              getWasmUrls: () => ({
                coreJsUrl: resolveDistrosUrl(manifest.ffmpeg.coreJs, self.location.href, manifest.distrosBase),
                wasmUrl: resolveDistrosUrl(manifest.ffmpeg.wasm, self.location.href, manifest.distrosBase),
              }),
            }),
            ...createOfficeCommands({
              getFsClient: getGuestFsClient,
            }),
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
  const init = await kernel.exec('sh', ['-euc', INIT_SCRIPT + '\n' + packageLaunchers(manifest.packages)], { user: 'root' })
  if (init.exitCode !== 0) {
    kernel.stop()
    throw new Error(`dsh-browser: Linux VM guest mount init failed (code=${String(init.exitCode)}): ${init.stderr}`)
  }
  const state: RunningVm = {
    kernel,
    backend: 'opfs',
    bootMs: Math.round(performance.now() - started),
  }
  active = state
  void kernel.exited.then(() => {
    if (active?.kernel === kernel) {
      active = null
      fsClient = null
    }
  })
  return state
}

/** Return the resident `dsh-fsd` RPC client, booting the VM on demand. */
export async function getGuestFsClient(): Promise<GuestFsClient> {
  if (fsClient !== null) return fsClient
  if (fsClientStarting !== null) return await fsClientStarting
  fsClientStarting = (async () => {
    const { kernel } = await getLinuxVm()
    const client = await GuestFsClient.spawn(kernel)
    fsClient = client
    void client.closedPromise.then(() => {
      if (fsClient === client) fsClient = null
    })
    return client
  })().finally(() => { fsClientStarting = null })
  return await fsClientStarting
}

/** Return `GuestFsClient` only when the Linux VM is already running (never triggers a cold boot). */
export async function getGuestFsClientIfRunning(): Promise<GuestFsClient | null> {
  if (active === null) return null
  return await getGuestFsClient()
}

/** Return the running Linux VM, booting it lazily on first demand. */
export async function getLinuxVm(): Promise<RunningVm> {
  if (active !== null) return active
  if (booting !== null) return await booting
  booting = bootOnce().finally(() => { booting = null })
  return await booting
}

/** Run one command inside the Linux VM over vsock (`kwtty`). */
export async function execInVm(
  file: string,
  args: readonly string[] = [],
  opts: { cwd?: string; env?: Record<string, string>; syncAfter?: boolean } = {},
): Promise<VmExecOutput> {
  const { kernel } = await getLinuxVm()
  const res: ExecResult<string> = await kernel.exec(file, args, {
    cwd: opts.cwd,
    env: opts.env,
    user: 'root',
  })
  if (opts.syncAfter) await kernel.sync()
  return {
    exitCode: res.exitCode,
    signal: res.signal,
    stdout: res.stdout,
    stderr: res.stderr,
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
  const pending = booting
  if (pending !== null) {
    try { await pending } catch { /* boot already failed */ }
  }
  await Promise.all([terminateFfmpegWorker(), terminateOfficeWorker()])
  const current = active
  if (current === null) return
  active = null
  const client = fsClient
  fsClient = null
  if (client !== null) {
    await client.close()
  }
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
