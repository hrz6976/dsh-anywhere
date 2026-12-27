/** Harness always runs in this browser. Optional SSH sessions only carry remote work. */
import '../shared/polyfills.ts'
import { INSTANCE_KEY } from '../shared/dsh-instances.ts'
import {
  chooseWorkerHostSource,
  connectWorkerHost,
} from '#dsh-runtime/client/index.ts'
import {
  deliverCallback, listenForBroadcastCallbacks, resolveHostConfig, suppressIosBlankPopup,
} from './account-bridge.ts'
import { createLocalMounts } from './local-mounts.ts'
import { createBrowserApi, createControlClient } from './control.ts'
import { createAppUpdates } from './app-updates.ts'
import { trackBoot } from './boot-progress.ts'
import { CHAT_ONLY_KEY, EXNREF_HINT_KEY, checkBrowser } from './browser-compatibility.ts'
import { resetScrollAfterKeyboard } from './ios-keyboard.ts'
import { runSandboxedJs } from './sandbox-eval.ts'
import { buildWorkspaceArchive, buildWorkspaceZip, filesToWorkspaceEntries, readWorkspaceArchive, type WorkspaceGroup } from './workspace-zip.ts'
import { sshWorkspaces } from './ssh.ts'
import { RemoteHostStore } from '../remote/host-store.ts'
import type { RemoteHostConfig, RemoteHostSecret } from '../remote/types.ts'
import { createMeshPlugins } from './mesh-plugins.ts'
import { lastSubnet, savedNode } from './mesh-startup.ts'

// The shell selects the content-addressed VFS and pins its Worker to this build.
const buildQuery = new URL(import.meta.url).search
const image = document.querySelector<HTMLElement>('#boot-progress')!.dataset.image!
const workerUrl = new URL(`./worker.js${buildQuery}`, import.meta.url)
const remoteWorkerUrl = new URL(`./remote-worker.js${buildQuery}`, import.meta.url)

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

// Wait for a working sandbox or an explicit choice to continue with Chat.
async function startBrowser() {
  if (!await checkBrowser()) return
  const updates = createAppUpdates(new URL(import.meta.url).searchParams.get('v')!, () => save())
  const controlled = !!navigator.serviceWorker?.controller
  if (controlled) {
    document.querySelector<HTMLElement>('#boot-progress [role=status]')!.textContent =
      /^zh\b/i.test(navigator.language) ? '正在检查更新' : 'Checking for updates'
    if (await updates.start()) {
      location.reload()
      return
    }
  }
  if (navigator.storage?.persist) void navigator.storage.persist().catch(() => false)
  suppressIosBlankPopup()
  resetScrollAfterKeyboard()

  let overlays: readonly (string | URL)[] = []
  if (new URLSearchParams(location.search).has('preview-fixture')) {
    overlays = (await chooseWorkerHostSource({ image })).overlays
  }

  const config = { ...resolveHostConfig(), easyTierCidr: (await savedNode('easytier'))?.ipv4 || lastSubnet() || undefined }
  const worker = new Worker(workerUrl, { type: 'module', name: 'dsh-host' })
  const ctrl = createControlClient(worker, config)
  const api = createBrowserApi(ctrl)
  const localMounts = createLocalMounts(ctrl)
  const networks = createMeshPlugins(new URL(import.meta.url), api)
  const save = () => Promise.all([api.flush(), networks.flush()])
  // Avoid downloading the VFS twice on first installation.
  const progress = trackBoot(ctrl, worker, () => { if (!controlled) void updates.start() })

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

  const ssh = sshWorkspaces(getRemoteHostStore, {
    preferences: api.getPreferences,
    meshes: networks.getSnapshot,
  }, remoteWorkerUrl, path => ctrl.call<void>('ensureSshWorkspace', { path }))
  ctrl.onEvent(event => {
    if (event.event === 'ssh-terminal') {
      void ssh.terminal(event)
      return
    }
    if (event.event !== 'ssh-command') return
    const { workspace, command, reply } = event
    const controller = new AbortController()
    reply.onmessage = () => controller.abort()
    void ssh.run(workspace, command, controller.signal).then(
      result => reply.postMessage({ result }),
      error => reply.postMessage({ error: String(error) }),
    ).finally(() => reply.close())
  })
  ;(globalThis as Record<string, unknown>).__DSH_BROWSER__ = {
    ...api,
    localMounts,
    updates,
    config,
    networks,
    get tailscale() { return networks.getSnapshot().tailscale?.api },
    get easytier() { return networks.getSnapshot().easytier?.api },
    remoteHosts: {
      ...createRemoteHostsApi(),
      ...ssh,
    },
    runSandboxedJs,
    onEvent: ctrl.onEvent,
    resetStorage: async () => {
      await (await getRemoteHostStore()).clearAll()
      localStorage.removeItem(INSTANCE_KEY)
      localStorage.removeItem(CHAT_ONLY_KEY)
      localStorage.removeItem(EXNREF_HINT_KEY)
      for (const key of Object.keys(localStorage)) if (key.startsWith('dsh-browser:ssh:')) localStorage.removeItem(key)
      await localMounts.reset()
      await networks.reset()
      return await api.resetStorage()
    },
    storageStatus: async () => ({ ...await api.storageStatus(), persisted: await persisted() }),
    exportWorkspaceZip: (...dirs: string[]) => buildWorkspaceZip(dirs, api.exportDirectory),
    exportWorkspaces: (groups: WorkspaceGroup[]) => buildWorkspaceArchive(groups, api.exportDirectory),
    readWorkspaceArchive,
    importWorkspaceFolder: ({ files, name }: Awaited<ReturnType<typeof readWorkspaceArchive>>) =>
      ctrl.call<string>('importWorkspaceFolder', { files, name }),
    importIntoWorkspace: async (files: readonly File[], dir?: string) => await api.importFiles(await filesToWorkspaceEntries(files), dir),
    deliverCallback: (href: string) => deliverCallback(ctrl, href),
  }

  const flush = () => { void save().catch(() => {}) }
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

await startBrowser()
