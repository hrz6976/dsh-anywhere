import { IOS_APP, resolveDistrosUrl, type DistroManifest } from '../../../shared/protocol.ts'
import { DSH_HOME, WORKSPACES, volume, type OpfsVfs } from '../../opfs-vfs.ts'
import { reportAsset } from '../../vm/assets.ts'
import { attachGuestNetwork } from '../../vm/network-host.ts'
import { edgeMounts, EdgeStorage } from './storage.ts'
import { prepareProfilePnpm } from './plugins.ts'
import type { EdgeLaunch, EdgeRequest, EdgeResponse } from './protocol.ts'

type Grant = { path: string; writable: boolean }
type Exit = { type: 'exit'; code: number } | { type: 'signal'; signal: number; coreDumped: false }
type Options = { cwd?: string; env?: Record<string, string> }
let host: { disk: OpfsVfs; archive: EdgeLaunch['archive'] }
const webProfile = DSH_HOME + '/profiles/web'
let profileIdle = Promise.resolve()

// Keep at most one idle Wasmer pool. Commands that overlap (e.g. a shell
// pipeline) still need independent workers. PTC owns its worker for the session.
type Runtime = { worker: Worker; detach?: () => void; authority?: string }
let idle: { runtime: Runtime; timer: ReturnType<typeof setTimeout> } | undefined

export function closeIdleEdge() {
  if (!idle) return
  const { worker, detach } = idle.runtime
  clearTimeout(idle.timer)
  idle = undefined
  detach?.()
  worker.onmessageerror = null
  worker.onerror = event => event.preventDefault()
  // Wasmer can stall while joining its thread pool. Only target this retired worker.
  setTimeout(() => worker.terminate(), 1_000)
  worker.postMessage({ type: 'shutdown' } satisfies EdgeRequest)
}

function acquire(authority?: string): Runtime {
  if (idle && idle.runtime.authority === authority) {
    const { runtime, timer } = idle
    clearTimeout(timer)
    idle = undefined
    return runtime
  }
  closeIdleEdge()
  const worker = new Worker(new URL('./edge-worker.js' + self.location.search, self.location.href), { type: 'module' })
  return { worker, authority, detach: authority ? attachGuestNetwork(worker) : undefined }
}

function release(runtime: Runtime) {
  closeIdleEdge()
  const { worker } = runtime
  worker.onmessage = null
  worker.onerror = event => { event.preventDefault(); closeIdleEdge() }
  worker.onmessageerror = closeIdleEdge
  idle = { runtime, timer: setTimeout(closeIdleEdge, IOS_APP ? 0 : 5_000) }
}

export function configureEdge(disk: OpfsVfs, manifest: Pick<DistroManifest, 'edge' | 'edgeBytes' | 'distrosBase'>): void {
  closeIdleEdge()
  const url = resolveDistrosUrl(manifest.edge, self.location.href, manifest.distrosBase)
  host = { disk, archive: { url, bytes: manifest.edgeBytes } }
}

function pipe() {
  let output!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({ start(controller) { output = controller } })
  return { stream, output }
}

/** Only the Host opens OPFS. Grant and revoke access for each command. */
export function spawnEdge(command: EdgeLaunch['command'], args: string[], cwd: string, env: Record<string, string>, roots: Grant[], kwbox = false) {
  if (!self.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
    throw Error('Edge.js requires cross-origin isolation (COOP and COEP)')
  }
  const owner = host
  const { disk, archive } = owner
  const storage = new EdgeStorage(disk, roots)
  const stdout = pipe(), stderr = pipe()
  const done = Promise.withResolvers<Exit>()
  const started = Promise.withResolvers<void>()
  let runtime: Runtime | undefined
  const send = (message: EdgeRequest) => runtime?.worker.postMessage(message)
  let stopped = false
  let killed = false
  let downloading = false
  let finish: Awaited<ReturnType<typeof prepareProfilePnpm>>
  function stop(outcome: Exit | Error) {
    if (stopped) return
    stopped = true
    if (downloading) reportAsset({ event: 'vm-component', name: 'edge', progress: null })
    storage.close()
    if (runtime) {
      if (runtime.authority && owner === host && !killed && !(outcome instanceof Error)) release(runtime)
      else {
        runtime.detach?.()
        runtime.worker.terminate()
      }
      runtime = undefined
    }
    started.resolve()
    stdout.output.close()
    stderr.output.close()
    if (outcome instanceof Error) done.reject(outcome)
    else done.resolve(outcome)
  }
  const fail = (error: unknown) => stop(error instanceof Error ? error : new Error(String(error)))
  const onMessage = ({ data }: MessageEvent<EdgeResponse | { type: 'wasmer-filesystem-rpc' }>) => {
    if (stopped) return
    switch (data.type) {
      case 'download':
        downloading = data.download.progress !== null
        reportAsset(data.download)
        break
      case 'wasmer-filesystem-rpc': void storage.respond(data).catch(fail); break
      case 'error': fail(data.message); break
      case 'stdout': stdout.output.enqueue(data.bytes); break
      case 'stderr': stderr.output.enqueue(data.bytes); break
      case 'exit':
        void (async () => {
          await finish?.(data.code)
          stop({ type: 'exit', code: data.code })
        })().catch(fail)
    }
  }
  function launch() {
    if (stopped) return
    runtime = acquire(command === 'ptc' ? undefined : JSON.stringify([kwbox, roots]))
    const { worker } = runtime
    worker.onerror = e => {
      e.preventDefault()
      fail(e.message || `Edge.js worker crashed while running ${command}`)
    }
    worker.onmessageerror = () => fail('Failed to decode Edge.js worker message')
    worker.onmessage = onMessage
    send({ type: 'launch', archive, mounts: edgeMounts(roots), command, cwd, args, env, kwbox })
    started.resolve()
  }
  if (!kwbox && command === 'pnpm' && cwd === webProfile) {
    // Profile reads and mutations share one runtime. Release the previous
    // mounts and finish linking before starting the next one.
    profileIdle = profileIdle.then(async () => {
      if (stopped) return
      finish = await prepareProfilePnpm(disk, cwd, args)
      launch()
      await done.promise
    }).catch(fail)
  } else {
    try { launch() } catch (error) { fail(error) }
  }
  const stdin = new WritableStream<string | Uint8Array>({
    async write(bytes) { await started.promise; send({ type: 'stdin', bytes }) },
    async close() { await started.promise; send({ type: 'eof' }) },
  })
  return {
    stdin, stdout: stdout.stream, stderr: stderr.stream, ended: done.promise,
    kill(signal?: string) {
      if (stopped) return
      killed = true
      if (!runtime || signal === 'SIGKILL') stop({ type: 'signal', signal: signal === 'SIGKILL' ? 9 : 15, coreDumped: false })
      else {
        send({ type: 'kill' })
        // This also covers a stalled fetch and a guest stuck in a synchronous loop.
        setTimeout(() => stop({ type: 'signal', signal: 15, coreDumped: false }), 500)
      }
    },
  }
}

export function spawnPtc(args: string[], cwd: string, roots: Grant[]) {
  return spawnEdge('ptc', args, cwd, {}, roots.filter(({ path }) => volume(path)))
}

export const edgeKernel = {
  async spawn(file: string, args: string[], options: Options) {
    if (file !== 'node' && file !== 'pnpm' && file !== 'npm' && file !== 'npx') throw Error('Unknown Edge.js command: ' + file)
    const cwd = options.cwd ?? WORKSPACES + '/default'
    const roots = [{ path: WORKSPACES, writable: file === 'node' }]
    if (cwd === webProfile) {
      roots.push({ path: cwd, writable: true })
    } else if (file !== 'node' && cwd.startsWith(WORKSPACES + '/')) {
      roots.push({ path: cwd, writable: true })
    }
    // Keep tool caches, rc files and credentials out of the user's private home.
    const env: Record<string, string> = { ...options.env, HOME: '/workspace', PATH: '/bin:/usr/bin', TMPDIR: '/tmp' }
    // Each libuv thread runs in its own WASIX worker. Profile disk I/O
    // already passes through one host, so avoid a second pool of idle threads.
    if (file === 'pnpm' && cwd === webProfile) env.UV_THREADPOOL_SIZE ??= '1'
    return spawnEdge(file, args, cwd, env, roots)
  },
}
