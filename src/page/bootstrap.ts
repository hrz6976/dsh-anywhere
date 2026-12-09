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
import { SshHostLink } from '../remote/ssh-link.ts'
import { readActiveHostRef, writeActiveHostRef, type ActiveHostRef, type RemoteLinkStatus } from '../remote/types.ts'
import { attachToTailscaleWorker, createAttachedTailscalePort, type TailscaleWorkerClient } from '../worker/tailscale/client.ts'
import type {
  RemoteHostConfig,
  RemoteHostSecret,
  TailscaleNodeConfig,
  TailscaleStatus,
  TailscaleWorkerEvent,
} from '../worker/tailscale/protocol.ts'

const TAILSCALE_AUTOSTART_KEY = 'dsh-browser:tailscale-enabled'

// The shell selects the content-addressed VFS and pins its Worker to this build.
const buildQuery = new URL(import.meta.url).search
const image = document.querySelector<HTMLElement>('#boot-progress')!.dataset.image!
const workerUrl = new URL(`./worker.js${buildQuery}`, import.meta.url)
const tailscaleWorkerUrl = new URL(`./tailscale-worker.js${buildQuery}`, import.meta.url)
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

function createRemoteHostsApi(getLink: () => SshHostLink | null) {
  return {
    list: async (): Promise<RemoteHostConfig[]> => {
      const { client } = ensureTailscaleWorker()
      return await client.listHosts()
    },
    save: async (host: RemoteHostConfig): Promise<RemoteHostConfig> => {
      const { client } = ensureTailscaleWorker()
      return await client.saveHost(host)
    },
    delete: async (hostId: string): Promise<{ deleted: true }> => {
      const { client } = ensureTailscaleWorker()
      return await client.deleteHost(hostId)
    },
    setSecret: async (hostId: string, secret: RemoteHostSecret | null, persist = false): Promise<{ saved: true }> => {
      const { client } = ensureTailscaleWorker()
      return await client.setHostSecret(hostId, secret, persist)
    },
    getSecret: async (hostId: string): Promise<RemoteHostSecret | null> => {
      const { client } = ensureTailscaleWorker()
      return await client.getHostSecret(hostId)
    },
    getLinkStatus: (): RemoteLinkStatus | null => getLink()?.status ?? null,
    restartManaged: async (): Promise<void> => {
      const link = getLink()
      if (link) await link.restartManaged()
    },
  }
}

const activeHost = readActiveHostRef()

if (activeHost.kind === 'remote') {
  // ── Remote Host Mode (dsh-go model: no local dsh-host Worker, no local VM) ──
  const { client: tsClient } = ensureTailscaleWorker()
  let activeLink: SshHostLink | null = null
  const progress = trackRemoteBoot(() => {
    registerServiceWorker(async () => { await tsClient.flush() })
  })

  const chrome = createHostChrome({
    onSwitchToLocal: () => { switchHost({ kind: 'local' }) },
    onRetry: () => { activeLink?.retry() },
    onRestartManaged: () => { void activeLink?.restartManaged().catch(() => {}) },
    onRespondHostKey: (requestId, accepted) => { void tsClient.sshRespondHostKey(requestId, accepted) },
  })

  tsClient.onEvent((evt) => {
    if (evt.event === 'authUrl') {
      chrome.showAuthUrl('Tailscale sign-in required', 'Authorize this browser node in Tailscale to connect to your remote host.', evt.url)
    } else if (evt.event === 'sshCheckUrl') {
      chrome.showAuthUrl('Tailscale SSH check mode', `Approve SSH access to ${evt.host}:\n${evt.banner}`, evt.url)
    } else if (evt.event === 'hostKeyVerify') {
      chrome.showHostKeyPrompt(evt.info)
    } else if (evt.event === 'state' && evt.state === 'Running') {
      chrome.clearAuthUrl()
    }
  })

  const tailscaleApi = {
    getStatus: () => tsClient.getStatus(),
    start: (cfg?: Partial<TailscaleNodeConfig>) => tsClient.start(cfg),
    login: () => tsClient.login(),
    logout: () => tsClient.logout(),
    setPrefs: (prefs: { exitNodeId?: string; routeAll?: boolean; routeBrowserFetchThroughExitNode?: boolean }) => tsClient.setPrefs(prefs),
    onEvent: (listener: (evt: TailscaleWorkerEvent) => void): (() => void) => {
      tailscaleListeners.add(listener)
      return () => { tailscaleListeners.delete(listener) }
    },
  }

  ;(globalThis as Record<string, unknown>).__DSH_BROWSER__ = {
    hostMode: 'remote' as const,
    activeHost,
    switchHost,
    tailscale: tailscaleApi,
    remoteHosts: createRemoteHostsApi(() => activeLink),
    runSandboxedJs,
    onEvent: () => () => {},
    resetStorage: async () => {
      try { localStorage.removeItem(TAILSCALE_AUTOSTART_KEY) } catch { /* ignore */ }
      writeActiveHostRef({ kind: 'local' })
      await activeLink?.close().catch(() => {})
      await tsClient.resetState().catch(() => {})
      location.reload()
    },
  }

  window.addEventListener('online', () => { activeLink?.kick() })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') activeLink?.kick()
    else void tsClient.flush().catch(() => {})
  })
  window.addEventListener('pagehide', () => { void tsClient.flush().catch(() => {}) })

  try {
    const hosts = await tsClient.listHosts()
    const target = hosts.find(h => h.id === activeHost.hostId)
    if (!target) {
      throw new Error(`Saved remote host "${activeHost.hostId}" was not found.`)
    }
    const link = new SshHostLink(tsClient, target)
    activeLink = link
    link.onEvent((evt) => {
      if (evt.type === 'status') {
        progress.update(evt.status.hostLabel, evt.status.detail)
        chrome.setLinkStatus(evt.status)
      }
    })
    await connectRemoteHost({
      tsClient,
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

  const config = resolveHostConfig()
  let tailscaleAttachedToHost = false

  const autoStartTailscale = (() => {
    try { return localStorage.getItem(TAILSCALE_AUTOSTART_KEY) === '1' } catch { return false }
  })()

  const initialTailscalePorts = autoStartTailscale
    ? (() => {
        const { worker: tsW, client: tsC } = ensureTailscaleWorker()
        tailscaleAttachedToHost = true
        void tsC.start().catch(() => {})
        return {
          tailscaleFetchPort: createAttachedTailscalePort(tsW),
          tailscaleVmPort: createAttachedTailscalePort(tsW),
        }
      })()
    : undefined

  const worker = new Worker(workerUrl, { type: 'module', name: 'dsh-host' })
  const ctrl = createControlClient(worker, config, initialTailscalePorts)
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

  async function ensureTailscaleAttached(restartVmIfRunning = false): Promise<TailscaleWorkerClient> {
    const { worker: tsW, client: tsC } = ensureTailscaleWorker()
    if (!tailscaleAttachedToHost) {
      tailscaleAttachedToHost = true
      const fetchPort = createAttachedTailscalePort(tsW)
      const vmPort = createAttachedTailscalePort(tsW)
      await api.setTailscalePorts(fetchPort, vmPort, restartVmIfRunning)
    }
    return tsC
  }

  const tailscaleApi = {
    getStatus: async (): Promise<TailscaleStatus> => {
      if (tailscaleClient === null) {
        return { phase: 'idle', ipnState: 'NoState', netMap: null, authUrl: null, config: {}, error: null }
      }
      return await tailscaleClient.getStatus()
    },
    start: async (cfg?: Partial<TailscaleNodeConfig>): Promise<TailscaleStatus> => {
      try { localStorage.setItem(TAILSCALE_AUTOSTART_KEY, '1') } catch { /* ignore */ }
      const tsC = await ensureTailscaleAttached(true)
      return await tsC.start(cfg)
    },
    login: async (): Promise<{ ok: true }> => {
      const tsC = await ensureTailscaleAttached(false)
      return await tsC.login()
    },
    logout: async (): Promise<{ ok: true }> => {
      try { localStorage.removeItem(TAILSCALE_AUTOSTART_KEY) } catch { /* ignore */ }
      if (tailscaleClient === null) return { ok: true }
      return await tailscaleClient.logout()
    },
    setPrefs: async (prefs: {
      exitNodeId?: string
      routeAll?: boolean
      routeBrowserFetchThroughExitNode?: boolean
    }): Promise<TailscaleStatus> => {
      const tsC = await ensureTailscaleAttached(false)
      return await tsC.setPrefs(prefs)
    },
    onEvent: (listener: (evt: TailscaleWorkerEvent) => void): (() => void) => {
      tailscaleListeners.add(listener)
      return () => { tailscaleListeners.delete(listener) }
    },
  }

  ;(globalThis as Record<string, unknown>).__DSH_BROWSER__ = {
    ...api,
    hostMode: 'local' as const,
    activeHost,
    switchHost,
    config,
    tailscale: tailscaleApi,
    remoteHosts: createRemoteHostsApi(() => null),
    runSandboxedJs,
    onEvent: ctrl.onEvent,
    resetStorage: async () => {
      try { localStorage.removeItem(TAILSCALE_AUTOSTART_KEY) } catch { /* ignore */ }
      writeActiveHostRef({ kind: 'local' })
      if (tailscaleClient !== null) {
        await tailscaleClient.resetState().catch(() => {})
      }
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
