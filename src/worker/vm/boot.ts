/**
 * Linux VM lifecycle manager for `dsh-host` (`unkernel` UP kernel in a nested Worker).
 *
 * Boots the stripped single-core UP `unkernel.wasm` against the Alpine `.erofs` distro image and
 * an OPFS-backed ext4 `/data` disk, then bind-mounts the three canonical guest roots so `realpath`
 * stays identical across the host and guest.
 */
import {
  checkSupport,
  createKernel,
  opfsAvailable,
  resetDataDisk,
  type DataDiskBackend,
  type ExecResult,
  type SupportReport,
  type WorkerKernel,
} from 'unkernel/web'
import { GuestFsClient } from './fs-client.ts'

export const DATA_DISK_NAME = 'dsh-data'
export const DATA_DISK_VERSION = 'v1'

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
  readonly backend: DataDiskBackend | null
  readonly bootMs: number | null
}

export interface VmExecOutput {
  readonly exitCode: number | null
  readonly signal: number | null
  readonly stdout: string
  readonly stderr: string
}

const INIT_SCRIPT = [
  'mkdir -p /data/workspaces/default /data/home /data/attachments /data/tmp',
  `mkdir -p ${GUEST_ROOTS.workspaces} ${GUEST_ROOTS.attachments} ${GUEST_ROOTS.tmp}`,
  `mountpoint -q ${GUEST_ROOTS.workspaces} || mount --bind /data/workspaces ${GUEST_ROOTS.workspaces}`,
  `mountpoint -q ${GUEST_ROOTS.attachments} || mount --bind /data/attachments ${GUEST_ROOTS.attachments}`,
  `mountpoint -q ${GUEST_ROOTS.tmp} || mount --bind /data/tmp ${GUEST_ROOTS.tmp}`,
].join('\n')

interface RunningVm {
  readonly kernel: WorkerKernel
  readonly backend: DataDiskBackend
  readonly bootMs: number
}

let active: RunningVm | null = null
let booting: Promise<RunningVm> | null = null
let fsClient: GuestFsClient | null = null
let fsClientStarting: Promise<GuestFsClient> | null = null
let fsdInstalledForKernel: WorkerKernel | null = null

function assetUrl(relativePath: string): string {
  return new URL(relativePath, self.location.href).href
}

export async function getVmStatus(): Promise<VmSupportStatus> {
  const [support, opfs] = await Promise.all([checkSupport(), opfsAvailable()])
  return {
    support,
    opfs,
    running: active !== null,
    backend: active?.backend ?? null,
    bootMs: active?.bootMs ?? null,
  }
}

async function bootOnce(): Promise<RunningVm> {
  const started = performance.now()
  const support = await checkSupport()
  if (!support.ok) {
    throw new Error(`dsh-browser: Linux VM unsupported in this browser (${support.problems.join('; ')})`)
  }
  const backend: DataDiskBackend = (await opfsAvailable()) ? 'opfs' : 'idb'
  const kernel = await createKernel({
    worker: true,
    cpus: 1,
    kernel: assetUrl('../vm/unkernel.wasm'),
    distro: assetUrl('../distros/alpine.erofs'),
    disks: [{ kind: 'data', template: 'bundled', backend, name: DATA_DISK_NAME, version: DATA_DISK_VERSION }],
    log: (line) => { console.info(`[unkernel] ${line}`) },
  })
  const init = await kernel.exec('sh', ['-euc', INIT_SCRIPT], { user: 'root' })
  if (init.exitCode !== 0) {
    kernel.stop()
    throw new Error(`dsh-browser: Linux VM guest mount init failed (code=${String(init.exitCode)}): ${init.stderr}`)
  }
  const state: RunningVm = {
    kernel,
    backend,
    bootMs: Math.round(performance.now() - started),
  }
  active = state
  void kernel.exited.then(() => {
    if (active?.kernel === kernel) active = null
    if (fsdInstalledForKernel === kernel) fsdInstalledForKernel = null
    fsClient = null
  })
  return state
}

async function ensureGuestFsd(kernel: WorkerKernel): Promise<void> {
  if (fsdInstalledForKernel === kernel) return
  const res = await fetch(assetUrl('../vm/dsh-fsd'))
  if (!res.ok) throw new Error(`dsh-browser: failed to fetch /vm/dsh-fsd (HTTP ${String(res.status)})`)
  const bytes = new Uint8Array(await res.arrayBuffer())
  const hashBuf = await crypto.subtle.digest('SHA-256', bytes)
  const digest = Array.from(new Uint8Array(hashBuf), b => b.toString(16).padStart(2, '0')).join('')

  const check = await kernel.exec(
    'sh',
    ['-c', 'test -x /data/.dsh-fsd && cat /data/.dsh-fsd.sha 2>/dev/null || true'],
    { user: 'root' },
  )
  if (check.stdout.trim() !== digest) {
    const install = await kernel.spawn(
      'sh',
      ['-ec', `cat > /data/.dsh-fsd.tmp && chmod 0755 /data/.dsh-fsd.tmp && mv /data/.dsh-fsd.tmp /data/.dsh-fsd && printf '%s\\n' '${digest}' > /data/.dsh-fsd.sha`],
      { pty: false, user: 'root' },
    )
    const stderrPromise = new Response(install.stderr).text()
    void install.stdout.cancel().catch(() => {})
    const writer = install.stdin.getWriter()
    await writer.write(bytes)
    await writer.close()
    const ended = await install.ended
    const stderrText = await stderrPromise
    if (ended.type !== 'exit' || ended.code !== 0) {
      throw new Error(`dsh-browser: failed to install /data/.dsh-fsd (${ended.type}): ${stderrText}`)
    }
  }
  fsdInstalledForKernel = kernel
}

/** Return the resident `dsh-fsd` RPC client, booting the VM and installing the binary on demand. */
export async function getGuestFsClient(): Promise<GuestFsClient> {
  if (fsClient !== null) return fsClient
  if (fsClientStarting !== null) return await fsClientStarting
  fsClientStarting = (async () => {
    const { kernel } = await getLinuxVm()
    await ensureGuestFsd(kernel)
    const client = await GuestFsClient.spawn(kernel)
    fsClient = client
    void client.closedPromise.then(() => {
      if (fsClient === client) fsClient = null
    })
    return client
  })().finally(() => { fsClientStarting = null })
  return await fsClientStarting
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

/** Flush durable ext4 writes and stop the Linux VM, releasing its OPFS SyncAccessHandle lock. */
export async function stopLinuxVm(): Promise<void> {
  const pending = booting
  if (pending !== null) {
    try { await pending } catch { /* boot already failed */ }
  }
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

/** Stop any running VM and wipe its persistent `/data` disk across both OPFS and IDB backends. */
export async function resetLinuxVmData(): Promise<void> {
  await stopLinuxVm()
  await Promise.allSettled([
    resetDataDisk({ name: DATA_DISK_NAME, version: DATA_DISK_VERSION, backend: 'opfs' }),
    resetDataDisk({ name: DATA_DISK_NAME, version: DATA_DISK_VERSION, backend: 'idb' }),
  ])
}
