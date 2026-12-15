import { resolveDistrosUrl, type DistroManifest } from '../../../shared/protocol.ts'
import { DSH_HOME, WORKSPACES, type OpfsVfs } from '../../opfs-vfs.ts'
import { attachGuestNetwork } from '../../vm/network-host.ts'
import { edgeMounts, EdgeStorage } from './storage.ts'
import { prepareProfilePnpm } from './plugins.ts'
import type { EdgeLaunch, EdgeRequest, EdgeResponse } from './protocol.ts'

type Grant = { path: string; writable: boolean }
type Exit = { type: 'exit'; code: number } | { type: 'signal'; signal: number; coreDumped: false }
type Options = { cwd?: string; env?: Record<string, string> }
let host: { disk: OpfsVfs; archive: string }

export function configureEdge(disk: OpfsVfs, manifest: DistroManifest): void {
  host = { disk, archive: resolveDistrosUrl(manifest.edge, self.location.href, manifest.distrosBase) }
}

function pipe() {
  let output!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({ start(controller) { output = controller } })
  return { stream, output }
}

/** One worker per authority and process lifetime. Only the Host ever opens OPFS. */
export function spawnEdge(command: EdgeLaunch['command'], args: string[], cwd: string, env: Record<string, string>, roots: Grant[], kwbox = false) {
  if (!self.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
    throw Error('Edge.js requires cross-origin isolation (COOP and COEP)')
  }
  const { disk, archive } = host
  const storage = new EdgeStorage(disk, roots)
  const stdout = pipe(), stderr = pipe()
  const done = Promise.withResolvers<Exit>()
  const worker = new Worker(new URL('./edge-worker.js' + self.location.search, self.location.href), { type: 'module' })
  const detach = command === 'ptc' ? undefined : attachGuestNetwork(worker)
  const send = (message: EdgeRequest) => worker.postMessage(message)
  let stopped = false
  let finish: Awaited<ReturnType<typeof prepareProfilePnpm>>
  function stop(outcome: Exit | Error) {
    if (stopped) return
    stopped = true
    detach?.()
    worker.terminate()
    storage.close()
    stdout.output.close()
    stderr.output.close()
    if (outcome instanceof Error) done.reject(outcome)
    else done.resolve(outcome)
  }
  const fail = (error: unknown) => stop(error instanceof Error ? error : new Error(String(error)))
  worker.onerror = e => fail(e.message || 'Edge.js worker crashed')
  worker.onmessageerror = () => fail('Failed to decode Edge.js worker message')
  worker.onmessage = ({ data }: MessageEvent<EdgeResponse | { type: 'wasmer-filesystem-rpc' }>) => {
    if (stopped) return
    switch (data.type) {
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
  const start = (async () => {
    if (!kwbox && command === 'pnpm') finish = await prepareProfilePnpm(disk, cwd, args)
    if (!stopped) send({ type: 'launch', archive, mounts: edgeMounts(roots), command, cwd, args, env, kwbox })
  })().catch(fail)
  const stdin = new WritableStream<string | Uint8Array>({
    async write(bytes) { await start; if (!stopped) send({ type: 'stdin', bytes }) },
    async close() { await start; if (!stopped) send({ type: 'eof' }) },
  })
  return {
    stdin, stdout: stdout.stream, stderr: stderr.stream, ended: done.promise,
    kill(signal?: string) {
      if (stopped) return
      if (signal === 'SIGKILL') stop({ type: 'signal', signal: 9, coreDumped: false })
      else {
        send({ type: 'kill' })
        // This also covers a stalled fetch and a guest stuck in a synchronous loop.
        setTimeout(() => stop({ type: 'signal', signal: 15, coreDumped: false }), 500)
      }
    },
  }
}

export function spawnPtc(args: string[], cwd: string, roots: Grant[]) {
  return spawnEdge('ptc', args, cwd, {}, roots)
}

export const edgeKernel = {
  async spawn(file: string, args: string[], options: Options) {
    if (file !== 'node' && file !== 'pnpm' && file !== 'npm' && file !== 'npx') throw Error('Unknown Edge.js command: ' + file)
    const cwd = options.cwd ?? WORKSPACES + '/default'
    const roots = [{ path: WORKSPACES, writable: file === 'node' }]
    if (cwd === DSH_HOME + '/profiles/web') {
      roots.push({ path: cwd, writable: true })
    } else if (file !== 'node' && cwd.startsWith(WORKSPACES + '/')) {
      roots.push({ path: cwd, writable: true })
    }
    // Keep tool caches, rc files and credentials out of the user's private home.
    const env = { ...options.env, HOME: '/workspace', PATH: '/bin:/usr/bin', TMPDIR: '/tmp' }
    return spawnEdge(file, args, cwd, env, roots)
  },
}
