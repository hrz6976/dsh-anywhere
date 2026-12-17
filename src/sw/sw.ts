/**
 * PWA Service Worker for dsh-browser.
 *
 * Precache entries (with revision hashes) are injected at build time by `workbox-build`'s
 * `injectManifest` (the Workbox manifest placeholder). Never intercepts `/_relay/*` or `/oauth/callback`.
 */
import { VM_ASSET_CACHE } from '../shared/protocol.ts'

declare const __DSH_DISTROS_ORIGIN__: string | undefined

type SwManifestEntry = string | { url: string; revision: string | null }

const sw = globalThis as unknown as ServiceWorkerGlobalScope
const MANIFEST: SwManifestEntry[] = (self as unknown as { __WB_MANIFEST: SwManifestEntry[] }).__WB_MANIFEST
const bootstrap = MANIFEST.map(e => typeof e === 'string' ? e : e.url).find(url => url.startsWith('./dsh-browser/bootstrap.js?v='))
if (!bootstrap) throw new Error('Missing versioned bootstrap in the precache manifest')
const build = new URL(bootstrap, sw.registration.scope).searchParams.get('v')

sw.addEventListener('message', event => {
  if (event.data === 'dsh:get-build') event.source?.postMessage({ type: 'dsh:build', build })
})

const REVISION_KEY = MANIFEST.map(e => typeof e === 'string' ? e : `${e.url}:${e.revision ?? ''}`).join('|')
const DISTROS_ORIGIN = typeof __DSH_DISTROS_ORIGIN__ === 'string' ? __DSH_DISTROS_ORIGIN__ : ''
const R2_PRECACHE_PATH = /^\/(?:vfs-image\.[a-f0-9]{16}\.tar\.gz|index\.[a-f0-9]{16}\.json)$/
const R2_OFFLINE_PATH = /^\/(?:vfs-image\.[a-f0-9]{16}\.tar\.gz|index\.[a-f0-9]{16}\.json|lazy\/[a-f0-9]{64}\.tar\.gz|edge\.[a-f0-9]{16}\.webc\.gz)$/

function isDistrosOrigin(origin: string): boolean {
  if (DISTROS_ORIGIN !== '' && origin === DISTROS_ORIGIN) return true
  // Allow loopback cross-origin CDN servers in local tests (e.g. 127.0.0.1:<cdnPort>).
  return (sw.location.hostname === '127.0.0.1' || sw.location.hostname === 'localhost')
    && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(origin)
}

function shortHash(input: string): string {
  let h = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

const CACHE_NAME = `dsh-browser-${shortHash(REVISION_KEY)}`

sw.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME)
    // Read distro-manifest.json first so immutable R2 precache entries resolve against distrosBase.
    const manifestEntry = MANIFEST.find(e => new URL(typeof e === 'string' ? e : e.url, sw.registration.scope).pathname.endsWith('/vm/distro-manifest.json'))
    const manifestUrl = new URL(typeof manifestEntry === 'string' ? manifestEntry : manifestEntry?.url ?? './vm/distro-manifest.json', sw.registration.scope)
    let distrosBase = ''
    const manifestRes = await fetch(manifestUrl, { cache: 'no-cache' })
    if (!manifestRes.ok) throw new Error(`Precache failed for ${manifestUrl.pathname}: HTTP ${manifestRes.status}`)
    await cache.put(manifestUrl, manifestRes.clone())
    const manifest = await manifestRes.json() as { distrosBase?: string }
    if (typeof manifest.distrosBase === 'string') {
      distrosBase = manifest.distrosBase.replace(/\/+$/, '')
    }

    // Fetch directly so .tar.gz archives keep raw application/gzip bytes without Content-Encoding.
    await Promise.all(MANIFEST.map(async entry => {
      const entryUrl = typeof entry === 'string' ? entry : entry.url
      const localUrl = new URL(entryUrl, sw.registration.scope)
      if (localUrl.href === manifestUrl.href) return
      const key = entryUrl.replace(/^\.?\//, '')
      const url = distrosBase !== '' && R2_PRECACHE_PATH.test(`/${key}`)
        ? new URL(key, new URL(`${distrosBase}/`, sw.registration.scope))
        : localUrl
      try {
        const res = await fetch(url, { cache: typeof entry !== 'string' && entry.revision === null ? 'force-cache' : 'no-cache' })
        if (!res.ok) throw new Error(`Precache failed for ${url.pathname}: HTTP ${res.status}`)
        // A rolling deployment can briefly return an index from a different release.
        if (key === 'index.html' && !(await res.clone().text()).includes(bootstrap!)) {
          throw new Error('The app shell does not match this service worker')
        }
        // Workers Static Assets redirects index.html to the scope root. A navigation
        // with manual redirect mode cannot use a response carrying that redirect.
        await cache.put(url, res.redirected ? new Response(res.body, res) : res)
      } catch (error) {
        // Only activate a version with a complete boot path; optional artwork can fill on use.
        if (/\.(?:html|js|css|json|tar\.gz)$/.test(url.pathname)) throw error
      }
    }))
    await sw.skipWaiting()
  })())
})

sw.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    await Promise.all(keys.filter(k => k.startsWith('dsh-browser-') && k !== CACHE_NAME).map(k => caches.delete(k)))
    await sw.clients.claim()
  })())
})

function sliceCachedRange(buf: ArrayBuffer, rangeHeader: string): Response {
  const total = buf.byteLength
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
  if (match === null || (match[1] === '' && match[2] === '')) {
    return new Response(null, { status: 416, headers: { 'content-range': `bytes */${String(total)}` } })
  }
  const start = match[1] === '' ? Math.max(0, total - Number(match[2])) : Number(match[1])
  const end = match[1] === '' || match[2] === '' ? total - 1 : Math.min(total - 1, Number(match[2]))
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
    return new Response(null, { status: 416, headers: { 'content-range': `bytes */${String(total)}` } })
  }
  return new Response(new Uint8Array(buf, start, end - start + 1), {
    status: 206,
    headers: {
      'content-type': 'application/octet-stream',
      'accept-ranges': 'bytes',
      'content-range': `bytes ${String(start)}-${String(end)}/${String(total)}`,
      'content-length': String(end - start + 1),
    },
  })
}

sw.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  const cacheFirst = async (): Promise<Response> => {
    const cache = await caches.open(CACHE_NAME)
    // R2 custom-domain CORS responses carry `Vary: Origin`; ignoreVary prevents false misses inside this single-origin SW.
    const cached = await cache.match(req.url, { ignoreVary: true })
    if (cached) return cached
    try {
      const res = await fetch(req)
      if (res.ok) event.waitUntil(cache.put(req.url, res.clone()).catch(() => {}))
      return res
    } catch {
      return new Response('Offline', { status: 503, statusText: 'Offline' })
    }
  }
  // Cache-first for offline-essential R2 objects served directly from the R2 custom domain (0 Worker invocations).
  if (url.origin !== sw.location.origin) {
    if (isDistrosOrigin(url.origin) && R2_OFFLINE_PATH.test(url.pathname)) {
      event.respondWith(cacheFirst())
    }
    return
  }
  if (!url.href.startsWith(sw.registration.scope)) return
  if (url.pathname === '/_relay' || url.pathname.startsWith('/_relay/') || url.pathname === '/oauth/callback') return

  // Proxy remote-only third-party plugin assets via the requesting client's SSH tunnel;
  // never persist remote host assets into the local static CacheStorage.
  const scopePath = new URL(sw.registration.scope).pathname
  const remoteAssetPrefix = `${scopePath}__remote_asset__/`
  if (url.pathname.startsWith(remoteAssetPrefix)) {
    const assetPath = url.pathname.slice(remoteAssetPrefix.length) + url.search
    event.respondWith((async () => {
      const client = event.clientId ? await sw.clients.get(event.clientId) : undefined
      if (!client) return new Response('No active client for remote asset', { status: 503 })
      return await new Promise<Response>((resolve) => {
        const ch = new MessageChannel()
        const timer = setTimeout(() => {
          ch.port1.close()
          resolve(new Response('Remote asset timed out', { status: 504 }))
        }, 30_000)
        ch.port1.onmessage = (msgEvent: MessageEvent<{
          ok: boolean
          status?: number
          statusText?: string
          headers?: [string, string][]
          body?: ArrayBuffer
          error?: string
        }>) => {
          clearTimeout(timer)
          ch.port1.close()
          const d = msgEvent.data
          if (!d?.ok) {
            resolve(new Response(d?.error ?? 'Remote asset fetch failed', { status: 502 }))
            return
          }
          resolve(new Response(d.body ?? null, {
            status: d.status ?? 200,
            statusText: d.statusText ?? '',
            headers: d.headers ?? [],
          }))
        }
        client.postMessage({ t: 'dsh-remote-asset', path: assetPath, port: ch.port2 }, [ch.port2])
      })
    })())
    return
  }

  // Optional runtime downloads use the HTTP cache / VM_ASSET_CACHE. Boot assets below also support offline reloads.
  if (/\/(?:python(?:-packages)?|fonts(?:-base)?|poppler-utils|chromium|libreoffice|ffmpeg-core|ort-wasm-simd-threaded|tailscale|ssh)\.[a-f0-9]{16}\./.test(url.pathname)) return
  // The Host Worker owns the durable cache for complete Linux assets.
  // Serve byte-range probes on cached `alpine-core.*.erofs` core images offline from Cache Storage; pass uncached ranges to network.
  const rangeHeader = req.headers.get('range')
  if (rangeHeader !== null) {
    if (url.pathname.endsWith('.erofs')) {
      event.respondWith((async () => {
        const cache = await caches.open(VM_ASSET_CACHE)
        const cached = await cache.match(url.href)
        if (cached) return sliceCachedRange(await cached.arrayBuffer(), rangeHeader)
        return await fetch(req)
      })())
    }
    return
  }

  if (/\/(unkernel\.[a-f0-9]+\.wasm|alpine-core\.[a-f0-9]+\.erofs)$/.test(url.pathname)) return

  // Serve this controller's installed shell. Registration checks independently for a new build.
  if (req.mode === 'navigate') {
    const scope = new URL(sw.registration.scope)
    if (url.pathname !== scope.pathname && url.pathname !== scope.pathname + 'index.html') return
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME)
      const indexUrl = new URL('./index.html', sw.registration.scope).href
      const installed = await cache.match(indexUrl)
      if (installed) return installed
      try {
        const res = await fetch(scope.href, { cache: 'no-cache', credentials: 'same-origin', redirect: 'error' })
        if (res.ok) event.waitUntil(cache.put(indexUrl, res.clone()).catch(() => {}))
        return res
      } catch {
        return (await cache.match(indexUrl)) ?? new Response('Offline — app shell not cached yet.', { status: 503 })
      }
    })())
    return
  }

  // Static shell, worker, VFS base image, and lazy archives: cache-first with runtime cache fill.
  event.respondWith(cacheFirst())
})

export {}
