import { fetchAsset } from './fetch-asset.ts'
// The kernel and the base distro are immutable. Cache complete responses across app builds,
// then let unkernel read the local distro Blob (including its HTTP-style Range probes).
import { IOS_APP, VM_ASSET_CACHE, type ControlEvent } from '../../shared/protocol.ts'

export type VmAssetProgress = Extract<ControlEvent, { event: 'vm-asset' }>

type AssetReporter = (event: Extract<ControlEvent, { event: 'vm-asset' | 'vm-component' }>) => void
export let reportAsset: AssetReporter = () => {}

export function setVmAssetReporter(report: AssetReporter): void {
  reportAsset = report
}

export async function cachedVmAsset(url: string, size: number): Promise<Blob | undefined> {
  try {
    const cache = await caches.open(VM_ASSET_CACHE)
    const blob = await (await cache.match(url))?.blob()
    return blob?.size === size ? blob : undefined
  } catch { return undefined }
}

export async function loadVmAsset(
  url: string, asset: VmAssetProgress['asset'], size: number, report: (event: VmAssetProgress) => void,
): Promise<Blob> {
  // The signed bundle already holds the full image. Avoid a second copy in WebKit storage.
  if (IOS_APP) {
    const response = await fetchAsset(url)
    if (!response.ok) throw new Error(`Failed to load ${asset}: HTTP ${response.status}`)
    const blob = await response.blob()
    if (blob.size !== size) throw new Error(`Incomplete bundled ${asset}`)
    report({ event: 'vm-asset', asset, state: 'ready', loaded: size, total: size })
    return blob
  }
  const cached = await cachedVmAsset(url, size)
  if (cached) {
    report({ event: 'vm-asset', asset, state: 'cached', loaded: size, total: size })
    return cached
  }
  const notify = (loaded: number, state: VmAssetProgress['state']) =>
    report({ event: 'vm-asset', asset, state, loaded, total: size })
  notify(0, 'loading')
  const response = await fetchAsset(url, { cache: 'force-cache' })
  if (!response.ok || !response.body) throw new Error(`Failed to load ${asset}: HTTP ${response.status}`)
  let loaded = 0
  let last = -Infinity
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      loaded += chunk.byteLength
      if (performance.now() - last > 100) {
        notify(loaded, 'loading')
        last = performance.now()
      }
      controller.enqueue(chunk)
    },
  }))
  const blob = await new Response(stream, { headers: { 'Content-Type': response.headers.get('Content-Type') ?? 'application/octet-stream' } }).blob()
  if (blob.size !== size) throw new Error(`Incomplete ${asset}: expected ${size} bytes, received ${blob.size}`)
  notify(loaded, 'ready')
  await caches.open(VM_ASSET_CACHE).then(cache => cache.put(url, new Response(blob))).catch(() => {})
  return blob
}
