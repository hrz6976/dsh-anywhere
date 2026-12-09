/**
 * Dedicated host Worker for the dsh-browser PWA.
 *
 * Mirrors upstream `webworker-runtime/src/worker.ts` and adds:
 * 1. Language polyfills and Node-shim fixes the packed `web` profile needs on every engine.
 * 2. Host-owned, OPFS-backed shared volumes with a memory-backed runtime image.
 * 3. A private control port (`dsh-browser-ctrl`) for storage, workspace I/O, VM lifecycle, and
 *    account-bridge events, so upstream's WorkerTunnel stays untouched.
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
import { installCryptoGlobals } from '#dsh-runtime/node/globals/crypto.ts'
import { resolveDistrosUrl, type ControlEvent, type ControlHandshake, type ControlRequest, type ControlResponse } from '../shared/protocol.ts'
import { configureAccountBridge, deliverOAuthCallback, rewriteTunnelFrame } from './account-bridge.ts'
import { extendNodeBuiltins, patchBufferBase64Url, patchNumericOpenFlags } from './node-patches.ts'
import { createCompositeVfs } from './composite-vfs.ts'
import { DSH_HOME, DSH_ROOT, OpfsVfs, USER_HOME, WORKSPACES } from './opfs-vfs.ts'
import { getBootManifest, preloadVmAssets, execInVm, getVmStatus, resetLinuxVmData, setVmEasyTierClient, setVmImage, setVmMemoryMiB, setVmNetworkBackend, setVmStore, setVmTailscaleClient, stopLinuxVm, syncLinuxVmIfRunning } from './vm/boot.ts'
import { runVmRuntimeProbe } from './vm/probes.ts'
import { TailscaleWorkerClient } from './tailscale/client.ts'
import { EasyTierWorkerClient } from './easytier/client.ts'
import { attachTailscaleFetchClient, installTailscaleFetch, resetTailscaleFetchCache, setTailscaleFetchBackend } from './tailscale-fetch.ts'
import { installWispFallbackFetch, setActiveWispUrl } from './wisp-fetch.ts'
import {
  getEffectiveWispUrl,
  getHostPreferencesStatus,
  loadHostPreferences,
  resetHostPreferences,
  saveHostPreferences,
  type PreferencesVfs,
} from './preferences.ts'
import { createWorkspaceOps, DEFAULT_WORKSPACE_DIR, seedDefaultWorkspace } from './workspace-ops.ts'

// Before the timer globals, so the wrappers close over the patched platform.
installAsyncContextHooks()
installTimerGlobals()
installCryptoGlobals()
patchBufferBase64Url()
patchNumericOpenFlags()
// Public egress is Wisp (direct-first); the optional Tailscale overlay is layered on top.
const nativeFetch = globalThis.fetch.bind(globalThis)
installWispFallbackFetch()
installTailscaleFetch(nativeFetch)

function attachTailscale(port: MessagePort): void {
  const client = new TailscaleWorkerClient(port)
  attachTailscaleFetchClient(client)
  setVmTailscaleClient(client)
}

function attachEasyTier(port: MessagePort): void {
  const client = new EasyTierWorkerClient(port)
  setVmEasyTierClient(client)
}

let host: WorkerHost | undefined
let controlPort: MessagePort | undefined
function reportBoot(phase: Extract<ControlEvent, { event: 'boot' }>['phase'], bytes?: number): void {
  controlPort?.postMessage({ event: 'boot', phase, bytes } satisfies ControlEvent)
}
const pending: unknown[] = []
let diskPromise: Promise<OpfsVfs> | undefined
function reportStorageError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  controlPort?.postMessage({ event: 'storage-error', message } satisfies ControlEvent)
}

const diskReady = (): Promise<OpfsVfs> => (diskPromise ??= OpfsVfs.open(reportStorageError).then(async disk => {
  try {
    await seedDefaultWorkspace(disk)
    const homePatch = DSH_HOME + '/cordis.patch.yml'
    if (!disk.existsSync(homePatch)) await disk.promises.writeFile(homePatch, '[]\n')
    const binDir = DSH_HOME + '/bin'
    if (!disk.existsSync(binDir)) disk.mkdirSync(binDir, { recursive: true })
    for (const cmd of ['lark-cli', 'wecom-cli']) {
      const wrapper = `${binDir}/${cmd}`
      if (!disk.existsSync(wrapper)) {
        await disk.promises.writeFile(wrapper, `#!/bin/sh\nexec /usr/bin/${cmd} "$@"\n`)
        disk.chmodSync(wrapper, 0o755)
      }
    }
    loadHostPreferences(disk)
    setActiveWispUrl(getEffectiveWispUrl())
    setTailscaleFetchBackend(getHostPreferencesStatus().networkBackend)
    setVmStore(disk)
    return disk
  } catch (error) {
    await disk.close().catch(() => {})
    throw error
  }
}))

function requireVfs() {
  const vfs = host?.vfs
  if (vfs === undefined) throw new Error('dsh-browser: the workspace is still booting')
  return vfs
}

async function handleControl(req: ControlRequest): Promise<unknown> {
  const disk = await diskReady()
  const ops = createWorkspaceOps(disk)
  switch (req.op) {
    case 'flush':
      try { await Promise.all([disk.flush(), syncLinuxVmIfRunning()]) }
      catch (error) { reportStorageError(error); throw error }
      return { flushed: true, backend: disk.backend }
    case 'storageStatus':
      return { backend: disk.backend, usage: disk.usage() }
    case 'resetStorage':
      resetHostPreferences()
      setActiveWispUrl(getEffectiveWispUrl())
      resetTailscaleFetchCache()
      await resetLinuxVmData()
      await disk.clear()
      return { reset: true, backend: disk.backend }
    case 'getPreferences':
      return getHostPreferencesStatus()
    case 'setPreferences': {
      const { preferences, networkBackendChanged, wispUrlChanged, sandboxChanged } = saveHostPreferences(
        requireVfs() as unknown as PreferencesVfs,
        req.payload ?? {},
      )
      await disk.flush()
      if (wispUrlChanged) setActiveWispUrl(getEffectiveWispUrl())
      if (networkBackendChanged) {
        setTailscaleFetchBackend(preferences.networkBackend)
        setVmNetworkBackend(preferences.networkBackend)
      }
      if (sandboxChanged) {
        if (preferences.sandbox) warmVmAssets()
        else await stopLinuxVm()
      }
      return getHostPreferencesStatus()
    }
    case 'setTailscalePort': {
      const { port } = (req.payload ?? {}) as { port?: MessagePort }
      if (!(port instanceof MessagePort)) throw new Error('setTailscalePort needs a MessagePort')
      attachTailscale(port)
      return { attached: true }
    }
    case 'setEasyTierPort': {
      const { port } = (req.payload ?? {}) as { port?: MessagePort }
      if (!(port instanceof MessagePort)) throw new Error('setEasyTierPort needs a MessagePort')
      attachEasyTier(port)
      return { attached: true }
    }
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
    case 'vmRuntimeProbe':
      return await runVmRuntimeProbe(host)
    case 'writeFile':
      return await ops.writeFile(req.payload as Parameters<typeof ops.writeFile>[0])
    case 'readFile':
      return await ops.readFile((req.payload as { path: string }).path)
    case 'exportDirectory':
      return { files: await ops.exportDirectory((req.payload as { dir?: string } | undefined)?.dir) }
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

function resolveVfsImageUrl(image: string, distrosBase?: string): string {
  if (!distrosBase) return image
  const parsed = new URL(image, self.location.href)
  const file = parsed.pathname.slice(parsed.pathname.lastIndexOf('/') + 1)
  if (parsed.origin !== self.location.origin || !/^vfs-image\.[a-f0-9]{16}\.tar\.gz$/.test(file)) {
    return image
  }
  return resolveDistrosUrl(file, self.location.href, distrosBase)
}

/** Download the VM assets early so the first shell command does not wait for them. */
function warmVmAssets(): void {
  void preloadVmAssets(event => controlPort?.postMessage(event)).catch(error => console.warn('Linux preload failed', error))
}

function startHost(image: string, overlays: string[]): void {
  reportBoot('storage')
  // Requests that arrive while the storage backend is probed queue in `pending`.
  void Promise.all([diskReady(), getBootManifest()]).then(([disk, manifest]) => {
    // Preferences are loaded by `diskReady`, so this honors a stored `sandbox: false`.
    warmVmAssets()
    const imageUrl = resolveVfsImageUrl(image, manifest.distrosBase)
    let bytes = 0
    let lastReport = -Infinity
    reportBoot('download', 0)
    const created = createWorkerHost({
      staticModules: extendNodeBuiltins(createNodeBuiltins()),
      staticModulePrefixes: REPLACED_PREFIXES,
      requestListener: whenRequestListener,
      alsCausality,
      image: imageUrl,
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
      root: DSH_ROOT,
      home: DSH_HOME,
      env: { HOME: USER_HOME },
      profileOverlayPaths: [DSH_ROOT + '/config/browser-platform.patch.yml'],
      createVfs: (imageVfs) => {
        reportBoot('restore')
        setVmImage(imageVfs)
        const vfs = createCompositeVfs(imageVfs, disk)
        ;(globalThis as { process?: { cwd: () => string } }).process!.cwd = () => DEFAULT_WORKSPACE_DIR
        reportBoot('host')
        return vfs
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

  if (isControlHandshake(data)) {
    const { port, config, tailscalePort, easytierPort } = data
    setVmMemoryMiB(data.memoryMiB)
    if (tailscalePort instanceof MessagePort) attachTailscale(tailscalePort)
    if (easytierPort instanceof MessagePort) attachEasyTier(easytierPort)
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
    pending.push(frame)
    return
  }
  const ready = host
  // A tunnel request belongs to no boundary: dispatch it at the context root.
  runAtAsyncContextRoot(() => { ready.handleMessage(frame) })
})
