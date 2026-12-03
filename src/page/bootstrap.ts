/**
 * Pre-Cordis PWA bootstrap for dsh-browser, spliced ahead of upstream `apps/web`'s entry tag.
 *
 * Spawns the persistent host Worker, opens the private control channel, and connects upstream's
 * WorkerTunnel. The UI for browser-only features lives in the packed client plugin
 * `plugins/browser-workspace`, which reaches this page through `window.__DSH_BROWSER__`.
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
import { trackBoot } from './boot-progress.ts'
import { resetScrollAfterKeyboard } from './ios-keyboard.ts'
import { runSandboxedJs } from './sandbox-eval.ts'
import { buildWorkspaceZip, filesToWorkspaceEntries } from './workspace-zip.ts'

// The shell selects the content-addressed VFS and pins its Worker to this build.
const buildQuery = new URL(import.meta.url).search
const image = document.querySelector<HTMLElement>('#boot-progress')!.dataset.image!
const workerUrl = new URL(`./worker.js${buildQuery}`, import.meta.url)

if (navigator.storage?.persist) void navigator.storage.persist().catch(() => false)

// The upstream preview chooser only appears when a fixture is requested explicitly.
let overlays: readonly (string | URL)[] = []
if (new URLSearchParams(location.search).has('preview-fixture')) {
  overlays = (await chooseWorkerHostSource({ image })).overlays
}

suppressIosBlankPopup()
resetScrollAfterKeyboard()
const config = resolveHostConfig()
const worker = new Worker(workerUrl, { type: 'module', name: 'dsh-host' })
const ctrl = createControlClient(worker, config)
const progress = trackBoot(ctrl, worker, () => {
  if (!('serviceWorker' in navigator)) return
  const hadController = navigator.serviceWorker.controller !== null
  let reloading = false
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return
    reloading = true
    void api.flush().catch(() => {}).finally(() => { location.reload() })
  })
  void navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' }).then((reg) => {
    const checkUpdate = (): void => { void reg.update().catch(() => {}) }
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkUpdate() })
    setInterval(checkUpdate, 30 * 60_000)
  }).catch((err: unknown) => {
    console.warn('[dsh-browser] Service Worker registration skipped:', err)
  })
})
const api = createBrowserApi(ctrl)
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

/** Page API used by the browser-workspace client plugin, tests and the console. */
;(globalThis as Record<string, unknown>).__DSH_BROWSER__ = {
  ...api,
  config,
  runSandboxedJs,
  onEvent: ctrl.onEvent,
  storageStatus: async () => ({ ...await api.storageStatus(), persisted: await persisted() }),
  exportWorkspaceZip: async (dir?: string) => {
    const { files } = await api.exportDirectory(dir)
    return { blob: new Blob([buildWorkspaceZip(files) as Uint8Array<ArrayBuffer>], { type: 'application/zip' }), files: files.length }
  },
  importIntoWorkspace: async (files: readonly File[], dir?: string) => await api.importFiles(await filesToWorkspaceEntries(files), dir),
  deliverCallback: (href: string) => deliverCallback(ctrl, href),
}

// Flush durable storage whenever the page backgrounds or unloads (mobile suspends aggressively).
// When entering bfcache (`event.persisted`), stop the Linux VM cleanly so the OPFS SyncAccessHandle
// lock is released and another tab or restore never hits DiskInUseError.
const flush = (): void => { void api.flush().catch(() => {}) }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush() })
window.addEventListener('pagehide', (event: PageTransitionEvent) => {
  if (event.persisted) void api.vmStop().catch(() => {})
  else flush()
})

try {
  await connectWorkerHost(worker, { image, overlays })
  // Client plugins such as `ui-deliverables` call `window.fetch('api/present.host')`,
  // `api/changes.summary`, etc. directly instead of `__DSH_TRANSPORT__.fetch`. Route same-origin
  // `/api/*` requests through the Worker tunnel so those Host routes answer instead of 404ing.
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
