/** Harness always runs in this browser. Optional SSH sessions only carry remote work. */
import '../shared/polyfills.ts'
import {
  chooseWorkerHostSource,
  connectWorkerHost,
} from '#dsh-runtime/client/index.ts'
import {
  deliverCallback, listenForBroadcastCallbacks, resolveHostConfig, suppressIosBlankPopup,
} from './account-bridge.ts'
import { createBrowserApi, createControlClient } from './control.ts'
import { trackBoot } from './boot-progress.ts'
import { resetScrollAfterKeyboard } from './ios-keyboard.ts'
import { runSandboxedJs } from './sandbox-eval.ts'
import { buildWorkspaceZip, filesToWorkspaceEntries } from './workspace-zip.ts'
import { handleCommand } from './ssh-approval.ts'
import { sshWorkspaces } from './ssh.ts'
import { RemoteHostStore } from '../remote/host-store.ts'
import type { RemoteHostConfig, RemoteHostSecret } from '../remote/types.ts'
import { attachToTailscaleWorker, createAttachedTailscalePort, type TailscaleWorkerClient } from '../worker/tailscale/client.ts'
import type {
  TailscaleStartOptions,
  TailscaleStatus,
  TailscaleWorkerEvent,
} from '../worker/tailscale/protocol.ts'
import { attachToEasyTierWorker, createAttachedEasyTierPort, type EasyTierWorkerClient } from '../worker/easytier/client.ts'
import type {
  EasyTierNodeConfig,
  EasyTierStartOptions,
  EasyTierStatus,
  EasyTierWorkerEvent,
} from '../worker/easytier/protocol.ts'

import { meshStartup, savedNode, setMeshStartup, shouldStartMesh } from './mesh-startup.ts'

// The shell selects the content-addressed VFS and pins its Worker to this build.
const buildQuery = new URL(import.meta.url).search
const image = document.querySelector<HTMLElement>('#boot-progress')!.dataset.image!
const workerUrl = new URL(`./worker.js${buildQuery}`, import.meta.url)
const tailscaleWorkerUrl = new URL(`./tailscale-worker.js${buildQuery}`, import.meta.url)
const easytierWorkerUrl = new URL(`./easytier-worker.js${buildQuery}`, import.meta.url)
const remoteWorkerUrl = new URL(`./remote-worker.js${buildQuery}`, import.meta.url)

if (navigator.storage?.persist) void navigator.storage.persist().catch(() => false)
suppressIosBlankPopup()
resetScrollAfterKeyboard()

function registerServiceWorker(beforeReload?: () => Promise<void>): void {
  if (!('serviceWorker' in navigator)) return
  const hadController = navigator.serviceWorker.controller !== null
  let reloading = false
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return
    reloading = true
    void (beforeReload ? beforeReload().catch(() => {}) : Promise.resolve()).finally(() => { location.reload() })
  })
  void navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' }).then((reg) => {
    const checkUpdate = (): void => { void reg.update().catch(() => {}) }
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkUpdate() })
    setInterval(checkUpdate, 30 * 60_000)
  }).catch((err: unknown) => {
    console.warn('[dsh-browser] Service Worker registration skipped:', err)
  })
}

let tailscaleWorker: Worker | null = null
let tailscaleClient: TailscaleWorkerClient | null = null
const tailscaleListeners = new Set<(evt: TailscaleWorkerEvent) => void>()

function ensureTailscaleWorker(): { worker: Worker; client: TailscaleWorkerClient } {
  if (tailscaleWorker !== null && tailscaleClient !== null) {
    return { worker: tailscaleWorker, client: tailscaleClient }
  }
  const tsWorker = new Worker(tailscaleWorkerUrl, { type: 'module', name: 'dsh-tailscale' })
  const tsClient = attachToTailscaleWorker(tsWorker)
  tsClient.onEvent((evt) => {
    for (const listener of tailscaleListeners) listener(evt)
  })
  tailscaleWorker = tsWorker
  tailscaleClient = tsClient
  return { worker: tsWorker, client: tsClient }
}

const IDLE_TAILSCALE_STATUS: TailscaleStatus = { phase: 'idle', ipnState: 'NoState', netMap: null, authUrl: null, config: {}, error: null }

/** Page API for the shared Tailscale node. `attach` runs before the node is first used (Local Mode hands it to `dsh-host`). */
function createTailscaleApi(attach: () => Promise<void> = async () => {}) {
  const ready = async (): Promise<TailscaleWorkerClient> => {
    const { client } = ensureTailscaleWorker()
    await attach()
    return client
  }
  return {
    getStatus: async (): Promise<TailscaleStatus> => await tailscaleClient?.getStatus() ?? { ...IDLE_TAILSCALE_STATUS, config: await savedNode('tailscale') ?? {} },
    start: async (cfg?: TailscaleStartOptions): Promise<TailscaleStatus> => {
      setMeshStartup('tailscale', true)
      return await (await ready()).start(cfg)
    },
    login: async () => {
      setMeshStartup('tailscale', true)
      return await (await ready()).login()
    },
    logout: async (): Promise<{ ok: true }> => {
      setMeshStartup('tailscale', false)
      return await tailscaleClient?.logout() ?? { ok: true }
    },
    setPrefs: async (prefs: { exitNodeId?: string; routeAll?: boolean }) =>
      await (await ready()).setPrefs(prefs),
    onEvent: (listener: (evt: TailscaleWorkerEvent) => void): (() => void) => {
      tailscaleListeners.add(listener)
      return () => { tailscaleListeners.delete(listener) }
    },
  }
}

let easytierWorker: Worker | null = null
let easytierClient: EasyTierWorkerClient | null = null
const easytierListeners = new Set<(evt: EasyTierWorkerEvent) => void>()

function browserSupportsJspi(): boolean {
  const wa = WebAssembly as unknown as { Suspending?: unknown; promising?: unknown }
  return typeof wa.Suspending === 'function' && typeof wa.promising === 'function'
}

function ensureEasyTierWorker(): { worker: Worker; client: EasyTierWorkerClient } {
  if (easytierWorker !== null && easytierClient !== null) {
    return { worker: easytierWorker, client: easytierClient }
  }
  const etWorker = new Worker(easytierWorkerUrl, { type: 'module', name: 'dsh-easytier' })
  const etClient = attachToEasyTierWorker(etWorker)
  etClient.onEvent((evt) => {
    for (const listener of easytierListeners) listener(evt)
  })
  easytierWorker = etWorker
  easytierClient = etClient
  return { worker: etWorker, client: etClient }
}

function idleEasyTierStatus(): EasyTierStatus {
  return browserSupportsJspi()
    ? { phase: 'idle', running: false, connections: 0, peerCount: 0, ipv4: null, config: {}, error: null }
    : {
        phase: 'unsupported',
        running: false,
        connections: 0,
        peerCount: 0,
        ipv4: null,
        config: {},
        error: 'EasyTier requires WebAssembly JSPI support (Chrome/Edge 137+ or Firefox 153+).',
      }
}

/** Page API for the shared EasyTier node. Lazily spawns the Worker on first start/config write. */
function createEasyTierApi(attach: () => Promise<void> = async () => {}) {
  const ready = async (): Promise<EasyTierWorkerClient> => {
    const { client } = ensureEasyTierWorker()
    await attach()
    return client
  }
  return {
    getStatus: async (): Promise<EasyTierStatus> => await easytierClient?.getStatus() ?? { ...idleEasyTierStatus(), config: await savedNode('easytier') ?? {} },
    start: async (cfg?: EasyTierStartOptions): Promise<EasyTierStatus> => {
      const next = await (await ready()).start(cfg)
      if (next.running) setMeshStartup('easytier', true)
      return next
    },
    stop: async (): Promise<EasyTierStatus> => {
      setMeshStartup('easytier', false)
      return await easytierClient?.stop() ?? idleEasyTierStatus()
    },
    setConfig: async (patch: Partial<EasyTierNodeConfig>): Promise<EasyTierStatus> =>
      await (await ready()).setConfig(patch),
    onEvent: (listener: (evt: EasyTierWorkerEvent) => void): (() => void) => {
      easytierListeners.add(listener)
      return () => { easytierListeners.delete(listener) }
    },
  }
}

let remoteHostStorePromise: Promise<RemoteHostStore> | null = null
function getRemoteHostStore(): Promise<RemoteHostStore> {
  return (remoteHostStorePromise ??= RemoteHostStore.open())
}

function createRemoteHostsApi() {
  return {
    list: async (): Promise<RemoteHostConfig[]> => (await getRemoteHostStore()).listHosts(),
    save: async (host: RemoteHostConfig, secret?: RemoteHostSecret, persist?: boolean): Promise<RemoteHostConfig> => {
      const store = await getRemoteHostStore()
      const saved = await store.saveHost(host)
      // saveHost invalidates credentials whenever the destination or account changes.
      if (persist !== undefined) await store.setHostSecret(host.id, secret ?? store.getHostSecret(host.id), persist)
      window.dispatchEvent(new Event('dsh-browser:hosts-changed'))
      return saved
    },
    delete: async (hostId: string): Promise<{ deleted: true }> => {
      await (await getRemoteHostStore()).deleteHost(hostId)
      window.dispatchEvent(new Event('dsh-browser:hosts-changed'))
      return { deleted: true }
    },
    setSecret: async (hostId: string, secret: RemoteHostSecret | null, persist = false): Promise<{ saved: true }> => {
      await (await getRemoteHostStore()).setHostSecret(hostId, secret, persist)
      return { saved: true }
    },
    credentialScope: async (hostId: string) => (await getRemoteHostStore()).credentialScope(hostId),
  }
}

// Publish the UI readiness gate before reading IndexedDB.
const boot = globalThis as { __DSH_BOOT_READY__?: PromiseWithResolvers<void> }
boot.__DSH_BOOT_READY__ ??= Promise.withResolvers<void>()

{
  let overlays: readonly (string | URL)[] = []
  if (new URLSearchParams(location.search).has('preview-fixture')) {
    overlays = (await chooseWorkerHostSource({ image })).overlays
  }

  const [autoStartTailscale, autoStartEasyTier, savedEasyTier] = await Promise.all([
    shouldStartMesh('tailscale'),
    browserSupportsJspi() && shouldStartMesh('easytier'),
    savedNode('easytier'),
  ])
  const config = { ...resolveHostConfig(), easyTierCidr: savedEasyTier?.ipv4 }
  let tailscaleAttachedToHost = autoStartTailscale
  const initialTailscalePort = autoStartTailscale
    ? (() => {
        const { worker: tsW, client: tsC } = ensureTailscaleWorker()
        void tsC.start().catch(() => {})
        return createAttachedTailscalePort(tsW)
      })()
    : undefined

  let easytierAttachedToHost = autoStartEasyTier
  const initialEasyTierPort = autoStartEasyTier
    ? (() => {
        const { worker: etW, client: etC } = ensureEasyTierWorker()
        void etC.start().catch(() => {})
        return createAttachedEasyTierPort(etW)
      })()
    : undefined

  const worker = new Worker(workerUrl, { type: 'module', name: 'dsh-host' })
  const ctrl = createControlClient(worker, config, initialTailscalePort, initialEasyTierPort)
  const api = createBrowserApi(ctrl)
  const progress = trackBoot(ctrl, worker, () => {
    registerServiceWorker(async () => { await api.flush() })
  })

  ctrl.onEvent(event => {
    if (event.event !== 'storage-error') return
    let banner = document.querySelector<HTMLElement>('#dsh-storage-error')
    if (!banner) {
      banner = document.createElement('div')
      banner.id = 'dsh-storage-error'
      banner.setAttribute('role', 'alert')
      Object.assign(banner.style, { position: 'fixed', top: '0', insetInline: '0', zIndex: '10000', padding: '0.75rem', background: '#9f2424', color: 'white' })
      document.body.append(banner)
    }
    banner.textContent = `Could not save browser files. ${event.message}`
  })
  const persisted = (): Promise<boolean | null> => navigator.storage?.persisted ? navigator.storage.persisted().catch(() => null) : Promise.resolve(null)

  const tailscaleApi = createTailscaleApi(async () => {
    if (tailscaleAttachedToHost) return
    tailscaleAttachedToHost = true
    await api.setTailscalePort(createAttachedTailscalePort(ensureTailscaleWorker().worker))
  })
  const easytierApi = createEasyTierApi(async () => {
    if (easytierAttachedToHost) return
    easytierAttachedToHost = true
    await api.setEasyTierPort(createAttachedEasyTierPort(ensureEasyTierWorker().worker))
  })

  const ssh = sshWorkspaces(getRemoteHostStore, {
    preferences: api.getPreferences,
    tailscale: tailscaleApi.getStatus,
    easytier: easytierApi.getStatus,
    tailscalePort: () => createAttachedTailscalePort(ensureTailscaleWorker().worker),
    easytierPort: () => createAttachedEasyTierPort(ensureEasyTierWorker().worker),
  }, remoteWorkerUrl)
  ctrl.onEvent(event => {
    if (event.event === 'ssh-command') void handleCommand(ssh, event)
  })
  ;(globalThis as Record<string, unknown>).__DSH_BROWSER__ = {
    ...api,
    config,
    meshStartup,
    tailscale: tailscaleApi,
    easytier: easytierApi,
    remoteHosts: {
      ...createRemoteHostsApi(),
      ...ssh,
    },
    runSandboxedJs,
    onEvent: ctrl.onEvent,
    resetStorage: async () => {
      await (await getRemoteHostStore()).clearAll()
      for (const key of Object.keys(localStorage)) if (key.startsWith('dsh-browser:ssh:')) localStorage.removeItem(key)
      setMeshStartup('tailscale', null)
      setMeshStartup('easytier', null)
      if (tailscaleClient || await savedNode('tailscale')) await ensureTailscaleWorker().client.resetState()
      if (easytierClient || await savedNode('easytier')) await ensureEasyTierWorker().client.resetState()
      return await api.resetStorage()
    },
    storageStatus: async () => ({ ...await api.storageStatus(), persisted: await persisted() }),
    exportWorkspaceZip: async (dir?: string) => {
      const { files } = await api.exportDirectory(dir)
      return { blob: new Blob([buildWorkspaceZip(files) as Uint8Array<ArrayBuffer>], { type: 'application/zip' }), files: files.length }
    },
    importIntoWorkspace: async (files: readonly File[], dir?: string) => await api.importFiles(await filesToWorkspaceEntries(files), dir),
    deliverCallback: (href: string) => deliverCallback(ctrl, href),
  }

  const flush = (): void => {
    void api.flush().catch(() => {})
    if (tailscaleClient !== null) void tailscaleClient.flush().catch(() => {})
    if (easytierClient !== null) void easytierClient.flush().catch(() => {})
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush() })
  window.addEventListener('pagehide', (event: PageTransitionEvent) => {
    if (event.persisted) void api.vmStop().catch(() => {})
    else flush()
  })

  try {
    await connectWorkerHost(worker, { image, overlays })
    const transport = (globalThis as { __DSH_TRANSPORT__?: { fetch: typeof fetch } }).__DSH_TRANSPORT__
    if (transport !== undefined) {
      const nativeFetch = globalThis.fetch.bind(globalThis)
      const basePath = new URL('./', document.baseURI).pathname
      const apiPrefix = `${basePath}api/`
      globalThis.fetch = function tunnelApiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        let url: URL
        try { url = new URL(href, document.baseURI) } catch { return nativeFetch(input, init) }
        if (url.origin === location.origin && url.pathname.startsWith(apiPrefix)) {
          const route = `/${url.pathname.slice(basePath.length)}${url.search}`
          return input instanceof Request ? transport.fetch(new Request(new URL(route, location.origin), input), init) : transport.fetch(route, init)
        }
        return nativeFetch(input, init)
      }
    }
    progress.client()
  } catch (error) {
    progress.fail(String(error))
    throw error
  }
  listenForBroadcastCallbacks(ctrl)
}
