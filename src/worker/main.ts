import { isSshWorkspace, sshRoot } from '../shared/ssh-workspace.ts'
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
import { configureEdge } from './modules/edge/index.ts'
import { createBackup, restoreBackup } from './state-backup.ts'
import { restoreProfilePlugins, watchProfilePlugins } from './modules/edge/plugins.ts'
import { localMounts, type LocalMount } from './mounts.ts'
import { attachSshTools } from './ssh-tool.ts'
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
import { setVmAssetReporter } from './vm/assets.ts'
import { getBootManifest, prepareVmAssets, vmDownloadSize, execInVm, getVmStatus, resetLinuxVmData, setVmImage, setVmMemoryMiB, setVmStore, stopLinuxVm, syncLinuxVmIfRunning } from './vm/boot.ts'
import { setVmEasyTierClient, setVmNetworkBackend, setVmTailscaleClient } from './vm/network-host.ts'
import { runVmRuntimeProbe } from './vm/probes.ts'
import { TailscaleWorkerClient } from './tailscale/client.ts'
import { EasyTierWorkerClient } from './easytier/client.ts'
import { createHttpRouter } from './net/http-router.ts'
import { createWispTransport } from './wisp-fetch.ts'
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
const nativeFetch = globalThis.fetch.bind(globalThis)
const wisp = createWispTransport({
  wispUrl: getEffectiveWispUrl(),
  loadWasm: () => nativeFetch(new URL(`../vm/epoxy.wasm${self.location.search}`, self.location.href)),
})
let tailscale: TailscaleWorkerClient | null = null
let easytier: EasyTierWorkerClient | null = null
let savedCidr: string | null = null
const easyTierCidr = () => easytier?.status?.config.ipv4 || easytier?.status?.ipv4 || savedCidr
let imageUrl: URL | undefined
const http = createHttpRouter({
  nativeFetch, wispFetch: wisp.fetch, pageOrigin: self.location.origin,
  easyTierCidr,
  getClient: () => tailscale,
  getStatus: () => tailscale?.status ?? null,
  getBackend: () => getHostPreferencesStatus().networkBackend,
  async ready(signal) {
    await diskReady()
    if (tailscale && !tailscale.status) {
      const initial = tailscale
      const timeout = AbortSignal.timeout(5000)
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
      stop.throwIfAborted()
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(stop.reason)
        stop.addEventListener('abort', abort, { once: true })
        void initial.getStatus().then(() => resolve(), reject).finally(() => stop.removeEventListener('abort', abort))
      })
      if (initial !== tailscale) throw new TypeError('Tailscale connection changed')
    }
  },
})
globalThis.fetch = (input, init) => {
  // The upstream image loader also fetches content-addressed archives beside the image.
  if (imageUrl && typeof input === 'string' && !init) {
    const url = new URL(input, self.location.href)
    if (url.href === imageUrl.href || (url.href.startsWith(new URL('lazy/', imageUrl).href)
      && /\/lazy\/[a-f0-9]{64}\.tar\.gz$/.test(url.href))) return nativeFetch(input)
  }
  return http.fetch(input, init)
}

function attachTailscale(port: MessagePort | null): void {
  const client = port && new TailscaleWorkerClient(port)
  tailscale?.close()
  tailscale = client
  setVmTailscaleClient(client)
}

function attachEasyTier(port: MessagePort | null): void {
  const client = port && new EasyTierWorkerClient(port)
  client?.onEvent(evt => {
    if (evt.event !== 'status' || client !== easytier) return
    const cidr = easyTierCidr()
    if (cidr === savedCidr) return
    savedCidr = cidr
    setVmNetworkBackend(getHostPreferencesStatus().networkBackend, savedCidr)
  })
  easytier?.close()
  easytier = client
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
    await restoreProfilePlugins(disk)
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
    wisp.setWispUrl(getEffectiveWispUrl())
    setVmStore(disk)
    setVmNetworkBackend(getHostPreferencesStatus().networkBackend, easyTierCidr())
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
    case 'createBackup':
      await syncLinuxVmIfRunning()
      return await createBackup(disk, (req.payload as { password: string }).password)
    case 'restoreBackup': {
      const { archive, password } = req.payload as { archive: Blob; password: string }
      return await restoreBackup(disk, archive, password)
    }
    case 'setLocalMounts':
      localMounts.set(req.payload as LocalMount[])
      return
    case 'resetStorage':
      localMounts.set([])
      resetHostPreferences()
      wisp.setWispUrl(getEffectiveWispUrl())
      http.learned.clear()
      savedCidr = null
      setVmNetworkBackend('wisp', null)
      await resetLinuxVmData()
      await disk.clear()
      return { reset: true, backend: disk.backend }
    case 'getPreferences':
      return getHostPreferencesStatus()
    case 'setPreferences': {
      const { preferences, networkBackendChanged, wispUrlChanged } = await saveHostPreferences(
        requireVfs() as unknown as PreferencesVfs,
        req.payload ?? {},
        () => disk.flush(),
      )
      if (wispUrlChanged) wisp.setWispUrl(getEffectiveWispUrl())
      if (networkBackendChanged || wispUrlChanged) {
        setVmNetworkBackend(preferences.networkBackend, easyTierCidr())
      }
      return getHostPreferencesStatus()
    }
    case 'setTailscalePort': {
      const { port } = (req.payload ?? {}) as { port?: MessagePort | null }
      if (port !== null && !(port instanceof MessagePort)) throw new Error('setTailscalePort needs a MessagePort')
      attachTailscale(port)
      return { attached: !!port }
    }
    case 'setEasyTierPort': {
      const { port } = (req.payload ?? {}) as { port?: MessagePort | null }
      if (port !== null && !(port instanceof MessagePort)) throw new Error('setEasyTierPort needs a MessagePort')
      attachEasyTier(port)
      return { attached: !!port }
    }
    case 'ensureSshWorkspace': {
      const { path } = req.payload as { path: string }
      if (!isSshWorkspace(path) || !/^[a-f0-9]{64}\/(?!\.{1,2}$)[^/\0\r\n]+$/.test(path.slice(sshRoot.length))) {
        throw new Error('Invalid SSH workspace')
      }
      disk.mkdirSync(path, { recursive: true })
      await disk.flush()
      return
    }
    case 'vmDownloadSize':
      return await vmDownloadSize()
    case 'prepareVmAssets':
      await prepareVmAssets()
      return
    case 'vmStatus':
      return await getVmStatus()
    case 'vmExec': {
      const { file, args, cwd, env, syncAfter = true } = req.payload as {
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
    case 'importWorkspaceFolder': {
      const { files, name } = req.payload as { files: Parameters<typeof ops.importFiles>[0]; name: string }
      return await ops.importWorkspaceFolder(files, name)
    }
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

function startHost(image: string, overlays: string[]): void {
  reportBoot('storage')
  // Requests that arrive while the storage backend is probed queue in `pending`.
  void Promise.all([diskReady(), getBootManifest()]).then(([disk, manifest]) => {
    configureEdge(disk, manifest)
    setVmAssetReporter(event => controlPort?.postMessage(event))
    imageUrl = new URL(resolveVfsImageUrl(image, manifest.distrosBase), self.location.href)
    let bytes = 0
    let lastReport = -Infinity
    reportBoot('download', 0)
    const created = createWorkerHost({
      staticModules: extendNodeBuiltins(createNodeBuiltins()),
      staticModulePrefixes: REPLACED_PREFIXES,
      requestListener: whenRequestListener,
      alsCausality,
      image: imageUrl.href,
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
      env: { HOME: USER_HOME, DSH_BROWSER: '1' },
      profileOverlayPaths: [DSH_ROOT + '/config/browser-platform.patch.yml'],
      createVfs: (imageVfs) => {
        reportBoot('restore')
        setVmImage(imageVfs)
        const vfs = createCompositeVfs(imageVfs, disk)
        localMounts.mirrorRoots(imageVfs)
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
    return created.start().then(() => { watchProfilePlugins(disk, created) })
  }).catch((error: unknown) => {
    controlPort?.postMessage({ event: 'boot-error', message: String(error) } satisfies ControlEvent)
  })
}

self.addEventListener('message', (event: MessageEvent) => {
  const data = event.data as Record<string, unknown> | null

  if (isControlHandshake(data)) {
    const { port, config } = data
    savedCidr = config.easyTierCidr ?? null
    setVmNetworkBackend(getHostPreferencesStatus().networkBackend, savedCidr)
    setVmMemoryMiB(data.memoryMiB)
    controlPort = port
    localMounts.onDenied = mount => port.postMessage({ event: 'local-mount-denied', id: mount.id } satisfies ControlEvent)
    attachSshTools(port)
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
