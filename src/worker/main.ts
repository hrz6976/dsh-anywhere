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
import { execInVm, getVmStatus, resetLinuxVmData, stopLinuxVm } from './vm/boot.ts'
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
