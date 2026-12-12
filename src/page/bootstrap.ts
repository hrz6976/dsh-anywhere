/**
 * Pre-Cordis PWA bootstrap for dsh-browser, spliced ahead of upstream `apps/web`'s entry tag.
 *
 * Supports two mutually exclusive runtime modes selected by `dsh-browser:active-host`:
 * - **Local Mode** (default): Spawns the persistent `dsh-host` Worker (OPFS + `unkernel` Linux VM),
 *   lazily spawns the Tailscale Worker when enabled, and connects upstream's `WorkerTunnel`.
 * - **Remote Mode** (`dsh-go` model): Spawns ONLY the Tailscale Worker, skips `dsh-host` Worker,
 *   VFS download, and `unkernel` VM completely, and mounts `apps/web` directly against the remote
 *   machine's loopback `dsh web` over Tailscale SSH (`src/page/remote-transport.ts`).
 */
import '../shared/polyfills.ts'
import {
  chooseWorkerHostSource,
  connectWorkerHost,
} from '#dsh-runtime/client/index.ts'
import {
  deliverCallback, listenForBroadcastCallbacks, resolveHostConfig, suppressIosBlankPopup,
} from './account-bridge.ts'
import { createBrowserApi, createControlClient } from './control.ts'
import { trackBoot, trackRemoteBoot } from './boot-progress.ts'
import { createHostChrome } from './host-chrome.ts'
import { resetScrollAfterKeyboard } from './ios-keyboard.ts'
import { connectRemoteHost } from './remote-transport.ts'
import { runSandboxedJs } from './sandbox-eval.ts'
import { buildWorkspaceZip, filesToWorkspaceEntries } from './workspace-zip.ts'
import { connectSsh } from './ssh.ts'
import { RemoteHostStore } from '../remote/host-store.ts'
import { SshHostLink } from '../remote/ssh-link.ts'
import {
  readActiveHostRef,
  writeActiveHostRef,
  type ActiveHostRef,
  type RemoteHostConfig,
  type RemoteHostSecret,
  type RemoteLinkStatus,
} from '../remote/types.ts'
import { RemoteSshWorkerClient } from '../worker/remote/client.ts'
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

import { savedNode, setMeshStartup, shouldStartMesh } from './mesh-startup.ts'

// The shell selects the content-addressed VFS and pins its Worker to this build.
const buildQuery = new URL(import.meta.url).search
const image = document.querySelector<HTMLElement>('#boot-progress')!.dataset.image!
const workerUrl = new URL(`./worker.js${buildQuery}`, import.meta.url)
const tailscaleWorkerUrl = new URL(`./tailscale-worker.js${buildQuery}`, import.meta.url)
const easytierWorkerUrl = new URL(`./easytier-worker.js${buildQuery}`, import.meta.url)
const remoteWorkerUrl = new URL(`./remote-worker.js${buildQuery}`, import.meta.url)
const browserWorkspaceUrl = new URL(`./browser-workspace.js${buildQuery}`, import.meta.url).href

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

function switchHost(ref: ActiveHostRef): void {
  writeActiveHostRef(ref)
  const url = new URL(location.href)
  if (url.searchParams.has('host')) {
    url.searchParams.delete('host')
    location.href = url.href
  } else {
    location.reload()
  }
}

let remoteHostStorePromise: Promise<RemoteHostStore> | null = null
function getRemoteHostStore(): Promise<RemoteHostStore> {
  return (remoteHostStorePromise ??= RemoteHostStore.open())
}

function createRemoteHostsApi(
  getLink: () => SshHostLink | null,
  linkStatusListeners?: Set<(status: RemoteLinkStatus) => void>,
) {
  return {
    list: async (): Promise<RemoteHostConfig[]> => (await getRemoteHostStore()).listHosts(),
    save: async (host: RemoteHostConfig): Promise<RemoteHostConfig> => await (await getRemoteHostStore()).saveHost(host),
    delete: async (hostId: string): Promise<{ deleted: true }> => {
      await (await getRemoteHostStore()).deleteHost(hostId)
      return { deleted: true }
    },
    setSecret: async (hostId: string, secret: RemoteHostSecret | null, persist = false): Promise<{ saved: true }> => {
      await (await getRemoteHostStore()).setHostSecret(hostId, secret, persist)
      return { saved: true }
    },
    getSecret: async (hostId: string): Promise<RemoteHostSecret | null> => (await getRemoteHostStore()).getHostSecret(hostId),
    getLinkStatus: (): RemoteLinkStatus | null => getLink()?.status ?? null,
    onLinkStatus: (listener: (status: RemoteLinkStatus) => void): (() => void) => {
      if (!linkStatusListeners) return () => {}
      linkStatusListeners.add(listener)
      return () => { linkStatusListeners.delete(listener) }
    },
    restartManaged: async (): Promise<void> => {
      const link = getLink()
      if (link) await link.restartManaged()
    },
  }
}

const activeHost = readActiveHostRef()

// The next module script can run during IndexedDB reads. Both Host transports
// settle this same deferred once they have registered the client modules.
const boot = globalThis as { __DSH_BOOT_READY__?: PromiseWithResolvers<void> }
boot.__DSH_BOOT_READY__ ??= Promise.withResolvers<void>()

if (activeHost.kind === 'remote') {
  // ── Remote Host Mode (dsh-go model: no local dsh-host Worker, no local VM) ──
  const remoteWorker = new Worker(remoteWorkerUrl, { type: 'module', name: 'dsh-remote-ssh' })
  const remoteClient = new RemoteSshWorkerClient(remoteWorker)
  const linkStatusListeners = new Set<(status: RemoteLinkStatus) => void>()
  let activeLink: SshHostLink | null = null
  const progress = trackRemoteBoot(() => {
    registerServiceWorker(async () => { await tailscaleClient?.flush() })
  })

  const chrome = createHostChrome({
    onSwitchToLocal: () => { switchHost({ kind: 'local' }) },
    onRetry: () => { activeLink?.retry() },
    onRestartManaged: () => { void activeLink?.restartManaged().catch(() => {}) },
    onRespondHostKey: (requestId, accepted) => { void remoteClient.sshRespondHostKey(requestId, accepted) },
  })

  remoteClient.onEvent((evt) => {
    if (evt.event === 'sshCheckUrl') {
      chrome.showAuthUrl('Tailscale SSH check mode', `Approve SSH access to ${evt.host}:\n${evt.banner}`, evt.url)
    } else if (evt.event === 'hostKeyVerify') {
      chrome.showHostKeyPrompt(evt.info)
    }
  })

  const tailscaleApi = createTailscaleApi()
  const easytierApi = createEasyTierApi()

  ;(globalThis as Record<string, unknown>).__DSH_BROWSER__ = {
    hostMode: 'remote' as const,
    activeHost,
    switchHost,
    tailscale: tailscaleApi,
    easytier: easytierApi,
    remoteHosts: createRemoteHostsApi(() => activeLink, linkStatusListeners),
    runSandboxedJs,
    onEvent: () => () => {},
    resetStorage: async () => {
      setMeshStartup('tailscale', null)
      setMeshStartup('easytier', null)
      writeActiveHostRef({ kind: 'local' })
      await activeLink?.close().catch(() => {})
      await (await getRemoteHostStore()).clearAll().catch(() => {})
      await tailscaleClient?.resetState().catch(() => {})
      await easytierClient?.resetState().catch(() => {})
      location.reload()
    },
  }

  window.addEventListener('online', () => { activeLink?.kick() })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') activeLink?.kick()
    else void tailscaleClient?.flush().catch(() => {})
  })
  window.addEventListener('pagehide', () => { void tailscaleClient?.flush().catch(() => {}) })

  try {
    const hostStore = await getRemoteHostStore()
    const target = hostStore.getHost(activeHost.hostId)
    if (!target) {
      throw new Error(`Saved remote host "${activeHost.hostId}" was not found.`)
    }

    // Spawn Tailscale Worker ONLY when this host uses the Tailscale transport.
    let tsClientForLink: TailscaleWorkerClient | null = null
    if (target.transport === 'tailscale') {
      const { worker: tsWorker, client: tsClient } = ensureTailscaleWorker()
      tsClientForLink = tsClient
      await remoteClient.attachTailscalePort(createAttachedTailscalePort(tsWorker))
      tsClient.onEvent((evt) => {
        if (evt.event === 'authUrl') {
          chrome.showAuthUrl('Tailscale sign-in required', 'Authorize this browser node in Tailscale to connect to your remote host.', evt.url)
        } else if (evt.event === 'state' && evt.state === 'Running') {
          chrome.clearAuthUrl()
        }
      })
    }

    const link = new SshHostLink({
      remote: remoteClient,
      ts: tsClientForLink,
      host: target,
      transport: target.transport,
      wispUrl: target.wispUrl,
      loadSecret: async () => hostStore.getHostSecret(target.id),
      onHostKeyPinned: async (keyType, fingerprint) => {
        await hostStore.setHostPin(target.id, keyType, fingerprint)
      },
    })
    activeLink = link
    link.onEvent((evt) => {
      if (evt.type === 'status') {
        progress.update(evt.status.hostLabel, evt.status.detail)
        chrome.setLinkStatus(evt.status)
        for (const listener of linkStatusListeners) listener(evt.status)
      }
    })
    await connectRemoteHost({
      remoteClient,
      link,
      browserWorkspaceUrl,
      onProgress: (detail) => { progress.update(target.label || target.host, detail) },
    })
    progress.client()
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    progress.fail(msg)
    chrome.setLinkStatus(activeLink?.status ?? {
      phase: 'failed',
      hostId: activeHost.hostId,
      hostLabel: activeHost.hostId,
      detail: 'Could not connect to remote host',
      error: msg,
      sharedInstanceConflict: false,
      hostKeyType: null,
      hostKeyFingerprint: null,
      endpoint: null,
    })
    throw error
  }
} else {
  // ── Local Browser Host Mode (Worker + OPFS + unkernel Linux VM) ─────────────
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

  ;(globalThis as Record<string, unknown>).__DSH_BROWSER__ = {
    ...api,
    hostMode: 'local' as const,
    activeHost,
    switchHost,
    config,
    tailscale: tailscaleApi,
    easytier: easytierApi,
    remoteHosts: {
      ...createRemoteHostsApi(() => null),
      async check(id: string, signal: AbortSignal = new AbortController().signal) {
        const ssh = await connectSsh(await getRemoteHostStore(), id, {
          preferences: api.getPreferences,
          tailscale: tailscaleApi.getStatus,
          easytier: easytierApi.getStatus,
          tailscalePort: () => createAttachedTailscalePort(ensureTailscaleWorker().worker),
          easytierPort: () => createAttachedEasyTierPort(ensureEasyTierWorker().worker),
        }, remoteWorkerUrl, signal)
        ssh.close()
        return ssh.cwd
      },
    },
    runSandboxedJs,
    onEvent: ctrl.onEvent,
    resetStorage: async () => {
      setMeshStartup('tailscale', null)
      setMeshStartup('easytier', null)
      writeActiveHostRef({ kind: 'local' })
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
