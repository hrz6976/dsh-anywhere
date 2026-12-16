import { IOS_APP, VM_ASSET_CACHE } from '../../shared/protocol.ts'
import { fetchAsset } from './fetch-asset.ts'

// Content-addressed runtime downloads. The iOS app already has a signed local copy.
export async function runtimeAsset(url: string, options: { method?: 'GET' | 'HEAD'; signal?: AbortSignal } = {}): Promise<Response> {
  if (url.startsWith('file://')) {
    const { createReadStream } = await import('node:fs')
    const { Readable } = await import('node:stream')
    return new Response(Readable.toWeb(createReadStream(new URL(url))) as ReadableStream<Uint8Array>)
  }
  const cache = !IOS_APP && typeof caches !== 'undefined'
    ? await caches.open(VM_ASSET_CACHE).catch(() => undefined)
    : undefined
  const hit = await cache?.match(url).catch(() => undefined)
  if (hit?.ok) return hit
  const response = await fetchAsset(url, { cache: 'force-cache', ...options })
  if (cache && response.ok && options.method !== 'HEAD') void cache.put(url, response.clone()).catch(() => {})
  return response
}
