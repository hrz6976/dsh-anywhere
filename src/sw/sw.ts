/**
 * PWA Service Worker for dsh-browser.
 *
 * Precache entries (with revision hashes) are injected at build time by `workbox-build`'s
 * `injectManifest` (the Workbox manifest placeholder). Never intercepts `/_relay/*` or `/oauth/callback`.
 */
import { VM_ASSET_CACHE } from '../shared/protocol.ts'

type SwManifestEntry = string | { url: string; revision: string | null }

const sw = globalThis as unknown as ServiceWorkerGlobalScope
const MANIFEST: SwManifestEntry[] = (self as unknown as { __WB_MANIFEST: SwManifestEntry[] }).__WB_MANIFEST
const REVISION_KEY = MANIFEST.map(e => typeof e === 'string' ? e : `${e.url}:${e.revision ?? ''}`).join('|')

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
    // Fetch directly so .tar.gz archives keep raw application/gzip bytes without Content-Encoding.
    await Promise.all(MANIFEST.map(async entry => {
      const url = new URL(typeof entry === 'string' ? entry : entry.url, sw.registration.scope)
      try {
        const res = await fetch(url, { cache: typeof entry !== 'string' && entry.revision === null ? 'force-cache' : 'no-cache' })
        if (!res.ok) throw new Error(`Precache failed for ${url.pathname}: HTTP ${res.status}`)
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
  // Never intercept cross-origin requests (e.g. api.deepseek.com, R2 custom domain) or same-origin relay / OAuth callbacks.
  if (url.origin !== sw.location.origin) return
  if (!url.href.startsWith(sw.registration.scope)) return
  if (url.pathname === '/_relay' || url.pathname.startsWith('/_relay/') || url.pathname === '/oauth/callback') return
  // Optional runtime downloads use the HTTP cache. Boot assets below also support offline reloads.
  if (/\/(?:python(?:-packages)?|fonts|poppler-utils|libreoffice(?:-data)?|ffmpeg-core)\.[a-f0-9]{16}\./.test(url.pathname)) return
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
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME)
    const cached = await cache.match(req.url)
    if (cached) return cached
    try {
      const res = await fetch(req)
      if (res.ok) event.waitUntil(cache.put(req.url, res.clone()).catch(() => {}))
      return res
    } catch {
      return new Response('Offline', { status: 503, statusText: 'Offline' })
    }
  })())
})

export {}
