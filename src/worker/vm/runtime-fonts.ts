import type { FontAsset, RuntimeFonts } from '../../shared/protocol.ts'
import { meteredBody, type DownloadProgressTracker } from './fetch-progress.ts'
import { runtimeAsset } from './runtime-asset.ts'
import { extractTarStream } from './tar-gz.ts'

export function resolveFonts(fonts: RuntimeFonts, resolve: (path: string) => string): RuntimeFonts {
  const asset = (file: FontAsset) => ({ ...file, url: resolve(file.url) })
  return {
    base: asset(fonts.base),
    faces: fonts.faces.map(face => face.asset ? { ...face, asset: asset(face.asset) } : face),
  }
}

export async function readFonts(
  fonts: RuntimeFonts,
  select: (face: RuntimeFonts['faces'][number]) => boolean,
  tracker?: DownloadProgressTracker,
  signal?: AbortSignal,
) {
  async function open(asset: FontAsset) {
    signal?.throwIfAborted()
    const res = await runtimeAsset(asset.url, { signal })
    if (!res.ok) throw Error('Missing font asset: ' + asset.url)
    const bytes = await new Response(meteredBody(res, tracker)).arrayBuffer()
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
    if (hex !== asset.sha256) throw Error('Font asset checksum mismatch: ' + asset.url)
    const compressed = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) { controller.enqueue(new Uint8Array(bytes)); controller.close() },
    })
    return compressed.pipeThrough(new DecompressionStream('gzip'))
  }

  const faces = fonts.faces.filter(select)
  const names = new Set(faces.filter(face => !face.asset).map(face => face.name))
  tracker?.expectRemaining((names.size ? 1 : 0) + faces.filter(face => face.asset).length)
  const base = names.size ? await extractTarStream(await open(fonts.base), name => names.has(name)) : undefined
  const loaded = []
  for (const { name, family, asset } of faces) {
    const bytes = asset ? new Uint8Array(await new Response(await open(asset)).arrayBuffer()) : base?.get(name)
    if (!bytes?.length) throw Error('Missing shared font: ' + name)
    loaded.push({ name, family, bytes })
  }
  return loaded
}
