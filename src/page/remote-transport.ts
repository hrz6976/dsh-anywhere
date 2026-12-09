/**
 * Page-side transport connecting stock `apps/web` to a remote `dsh web` server
 * over Tailscale SSH (`SshHostLink`).
 *
 * Key invariants:
 * - Installs `window.__DSH_TRANSPORT__` with `fetch` + `createWebSocket` +
 *   `loadBundle` + `resolveAsset` + `ownsHost: true` so upstream
 *   `@deepseek-ai/dsh-client-connection` runs its native `/api/remote.mux`
 *   WebSocket client unchanged.
 * - Replays the remote host's `GET /` injected `<script>`/`<style>` rows while
 *   leaving remote `window.__DSH_BOOT__` **untouched**. Registers our local
 *   `@dsh-browser/browser-workspace` plugin via a wrapped `modules.entries.start`
 *   → `loader.create(...)` so `client-hmr`'s `entries.sync` never unmounts it.
 * - Never boots the local `dsh-host` Worker or `unkernel` Alpine Linux VM.
 */
import type { SshHostLink } from '../remote/ssh-link.ts'
import type { RemoteSshWorkerClient } from '../worker/remote/client.ts'
import type { RemoteConnectionWebSocket } from '../worker/remote/protocol.ts'

export const REMOTE_ASSET_PREFIX = '/__remote_asset__/'
const BROWSER_WORKSPACE_PLUGIN_ID = '@dsh-browser/browser-workspace'

export interface RemoteHtmlElementRow {
  readonly kind: 'style' | 'script-inline' | 'script-src'
  readonly placement: 'head' | 'body'
  readonly content: string
}

const READY_MARKUP_RE = /__DSH_BOOT_READY__/

/**
 * Extract the remote `dsh web` server's injected `<style>`, inline `<script>`,
 * and plugin `<script src="plugins/...">` rows from `GET /` HTML, skipping the
 * remote Vite shell entry (`type="module"`) and `READY_MARKUP`.
 */
export function extractRemoteIndexRows(html: string): RemoteHtmlElementRow[] {
  const parser = new DOMParser()
  const doc = parser.parseFromString(html, 'text/html')
  const rows: RemoteHtmlElementRow[] = []

  const collect = (root: Element | null, placement: 'head' | 'body'): void => {
    if (!root) return
    for (const child of Array.from(root.children)) {
      const tag = child.tagName.toUpperCase()
      if (tag === 'STYLE') {
        const text = child.textContent ?? ''
        if (text.trim() !== '') rows.push({ kind: 'style', placement, content: text })
      } else if (tag === 'SCRIPT') {
        const type = (child.getAttribute('type') ?? '').trim().toLowerCase()
        if (type === 'module') continue
        const src = child.getAttribute('src')
        if (src) {
          // Only load remote plugin/runtime scripts; skip remote shell `/assets/*`.
          if (/^(?:\.?\/)?assets\//.test(src)) continue
          rows.push({ kind: 'script-src', placement, content: src })
        } else {
          const text = child.textContent ?? ''
          if (text.trim() === '' || READY_MARKUP_RE.test(text)) continue
          rows.push({ kind: 'script-inline', placement, content: text })
        }
      }
    }
  }

  collect(doc.head, 'head')
  collect(doc.body, 'body')
  return rows
}

/** Normalize a relative or same-origin URL into a remote path (`/...`) for the pinned SSH session. */
export function toRemotePath(input: string | URL, baseHref: string): string {
  const parsed = new URL(typeof input === 'string' ? input : input.href, baseHref)
  return `${parsed.pathname}${parsed.search}`
}

function executeClassicScriptBlob(code: string, sourceUrl: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const blob = new Blob([`${code}\n//# sourceURL=${sourceUrl}\n`], { type: 'text/javascript' })
    const blobUrl = URL.createObjectURL(blob)
    const script = document.createElement('script')
    script.src = blobUrl
    script.onload = () => {
      URL.revokeObjectURL(blobUrl)
      script.remove()
      resolve()
    }
    script.onerror = () => {
      URL.revokeObjectURL(blobUrl)
      script.remove()
      reject(new Error(`remote-transport: failed to execute bundle ${sourceUrl}`))
    }
    document.head.append(script)
  })
}

interface RemoteModuleLoaderTarget {
  create?: (options: unknown) => {
    entries?: {
      start?: (loader: { create(input: { name: string }): Promise<unknown> }, manifest: unknown) => Promise<void>
    }
  }
}

/**
 * Wrap `window.__ModuleLoader__.create` so after the remote Host's manifest
 * entries finish starting, our static `@dsh-browser/browser-workspace` plugin is
 * started via `loader.create(...)` (unmanaged by `entries.sync`, so
 * `client-hmr` will never unmount it).
 */
function hookBrowserWorkspaceRegistration(staticPluginUrl: string, nativeFetch: typeof fetch): void {
  const win = globalThis as unknown as { __ModuleLoader__?: RemoteModuleLoaderTarget }
  const loaderTarget = win.__ModuleLoader__
  if (!loaderTarget || typeof loaderTarget.create !== 'function') return

  const origCreate = loaderTarget.create.bind(loaderTarget)
  loaderTarget.create = (options: unknown) => {
    const modules = origCreate(options)
    const entries = modules?.entries
    if (entries && typeof entries.start === 'function') {
      const origStart = entries.start.bind(entries)
      entries.start = async (loader, manifest) => {
        await origStart(loader, manifest)
        try {
          const res = await nativeFetch(staticPluginUrl)
          if (res.ok) {
            await executeClassicScriptBlob(await res.text(), staticPluginUrl)
            await loader.create({ name: BROWSER_WORKSPACE_PLUGIN_ID })
          }
        } catch (err) {
          console.warn('[dsh-browser] Remote mode browser-workspace plugin skipped:', err)
        }
      }
    }
    return modules
  }
}

export interface RemoteTransportOptions {
  readonly remoteClient: RemoteSshWorkerClient
  readonly link: SshHostLink
  readonly browserWorkspaceUrl: string
  readonly nativeFetch?: typeof fetch
  readonly onProgress?: (detail: string) => void
}

export interface RemoteHostTransportHandle {
  readonly fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  dispose(): void
}

/**
 * Connect to the remote `dsh web` host via `link`, install `__DSH_TRANSPORT__`
 * and `__DSH_FILE_UPLOAD__`, replay the remote index injections, and resolve
 * `__DSH_BOOT_READY__` so `apps/web` mounts against the remote Host.
 */
export async function connectRemoteHost(options: RemoteTransportOptions): Promise<RemoteHostTransportHandle> {
  const nativeFetch = options.nativeFetch ?? globalThis.fetch.bind(globalThis)
  const ready = ((globalThis as { __DSH_BOOT_READY__?: PromiseWithResolvers<void> }).__DSH_BOOT_READY__ ??= Promise.withResolvers<void>())
  void ready.promise.catch(() => {})

  const remoteFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : null
    const targetUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url
    const remotePath = toRemotePath(targetUrl, document.baseURI)
    const mergedInit: RequestInit = req
      ? {
          method: init?.method ?? req.method,
          headers: init?.headers ?? req.headers,
          body: init?.body !== undefined ? init.body : (req.method !== 'GET' && req.method !== 'HEAD' ? req.body : undefined),
          redirect: init?.redirect ?? req.redirect,
          signal: init?.signal ?? req.signal,
        }
      : (init ?? {})
    return await options.remoteClient.fetch(options.link.sessionId, remotePath, mergedInit)
  }

  const createWebSocket = (url: string): RemoteConnectionWebSocket => {
    // `openConnectionWebSocket` resolves `/api/remote.mux` against `document.baseURI`
    // (dsh-browser's origin). Forward ONLY `pathname + search` to the pinned SSH session.
    const parsed = new URL(url, document.baseURI)
    return options.remoteClient.createWebSocket(options.link.sessionId, `${parsed.pathname}${parsed.search}`)
  }

  const loadBundle = async (url: string): Promise<void> => {
    const res = await remoteFetch(url, { method: 'GET' })
    if (!res.ok) throw new Error(`remote-transport: failed to load bundle ${url} (HTTP ${String(res.status)})`)
    await executeClassicScriptBlob(await res.text(), url)
  }

  const resolveAsset = (reference: string): string => {
    // Route through SW proxy when active so remote-only third-party plugin assets also load,
    // scoped under the app's base path (works identically on sub-path deployments like GitHub Pages).
    if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
      const clean = reference.replace(/^\/+/, '')
      const basePath = new URL('./', document.baseURI).pathname
      return `${basePath}__remote_asset__/${clean}`
    }
    return reference
  }

  // Answer Service Worker `/__remote_asset__/*` requests over MessageChannel.
  const onSwMessage = (event: MessageEvent): void => {
    const data = event.data as { t?: string; path?: string; port?: MessagePort } | null
    if (data?.t !== 'dsh-remote-asset' || typeof data.path !== 'string' || !(data.port instanceof MessagePort)) return
    const replyPort = data.port
    void remoteFetch(`/${data.path.replace(/^\/+/, '')}`, { method: 'GET' }).then(async (res) => {
      const body = await res.arrayBuffer()
      const headers: [string, string][] = []
      res.headers.forEach((v, k) => { headers.push([k, v]) })
      replyPort.postMessage({ ok: true, status: res.status, statusText: res.statusText, headers, body }, [body])
    }, (err: unknown) => {
      replyPort.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) })
    })
  }
  navigator.serviceWorker?.addEventListener('message', onSwMessage)

  try {
    options.onProgress?.('Connecting to remote host over SSH…')
    await options.link.open()

    // Install upstream transport hooks BEFORE replaying remote index scripts.
    ;(globalThis as Record<string, unknown>).__DSH_TRANSPORT__ = {
      fetch: remoteFetch,
      createWebSocket,
      loadBundle,
      resolveAsset,
      ownsHost: true,
    }
    ;(globalThis as Record<string, unknown>).__DSH_FILE_UPLOAD__ = {
      fetch: remoteFetch,
    }

    // Patch page `window.fetch` for same-origin `/api/*` so plugins calling `fetch('api/...')` reach remote host.
    const basePath = new URL('./', document.baseURI).pathname
    const apiPrefix = `${basePath}api/`
    globalThis.fetch = function tunnelRemoteApiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      let parsed: URL
      try { parsed = new URL(href, document.baseURI) } catch { return nativeFetch(input, init) }
      if (parsed.origin === location.origin && parsed.pathname.startsWith(apiPrefix)) {
        const route = `/${parsed.pathname.slice(basePath.length)}${parsed.search}`
        return input instanceof Request
          ? remoteFetch(new Request(new URL(route, location.origin), input), init)
          : remoteFetch(route, init)
      }
      return nativeFetch(input, init)
    }

    options.onProgress?.('Loading remote dsh web boot manifest…')
    const indexRes = await remoteFetch('/', { method: 'GET' })
    if (!indexRes.ok) {
      throw new Error(`Remote dsh web returned HTTP ${String(indexRes.status)} on GET /`)
    }
    const html = await indexRes.text()
    const rows = extractRemoteIndexRows(html)

    for (const row of rows) {
      if (row.kind === 'style') {
        const style = document.createElement('style')
        style.textContent = row.content
        document.head.append(style)
      } else if (row.kind === 'script-inline') {
        const script = document.createElement('script')
        script.textContent = row.content
        ;(row.placement === 'head' ? document.head : document.body).append(script)
      } else if (row.kind === 'script-src') {
        await loadBundle(row.content)
      }
    }

    const win = globalThis as Record<string, unknown>
    if (win.__ModuleLoader__ === undefined || win.__DSH_BOOT__ === undefined) {
      throw new Error('Remote dsh web did not provide __ModuleLoader__ / __DSH_BOOT__ (incompatible remote version).')
    }

    // Register local browser-workspace plugin without mutating remote __DSH_BOOT__.
    hookBrowserWorkspaceRegistration(options.browserWorkspaceUrl, nativeFetch)

    ready.resolve()
    return {
      fetch: remoteFetch,
      dispose: () => {
        navigator.serviceWorker?.removeEventListener('message', onSwMessage)
      },
    }
  } catch (err) {
    navigator.serviceWorker?.removeEventListener('message', onSwMessage)
    ready.reject(err)
    throw err
  }
}
