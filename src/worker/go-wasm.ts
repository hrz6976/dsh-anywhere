/**
 * Shared Go WASM loader for dedicated workers (`tailscale-worker`, `remote-worker`).
 *
 * Bundles `prebuilds/wasm_exec.js` directly (no `new Function` / `unsafe-eval`, no
 * separate R2 fetch) and stream-decompresses `.wasm.gz` prebuilds straight into
 * `WebAssembly.instantiateStreaming` via `DecompressionStream('gzip')`.
 */
import '../../prebuilds/wasm_exec.js'
import { VM_ASSET_CACHE } from '../shared/protocol.ts'

interface GoRuntime {
  readonly importObject: WebAssembly.Imports
  run(instance: WebAssembly.Instance): Promise<void>
}

type GoRuntimeConstructor = new () => GoRuntime

export interface LoadGoWasmOptions {
  readonly url: string
  readonly expectedBytes?: number
  readonly onProgress?: (loaded: number, total: number) => void
  readonly onExitError?: (err: unknown) => void
}

function trackProgressStream(
  body: ReadableStream<Uint8Array>,
  total: number,
  onProgress?: (loaded: number, total: number) => void,
): ReadableStream<Uint8Array> {
  if (!onProgress) return body
  let loaded = 0
  let lastEmit = -Infinity
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      loaded += chunk.byteLength
      const now = performance.now()
      if (now - lastEmit >= 100) {
        onProgress(loaded, total || loaded)
        lastEmit = now
      }
      controller.enqueue(chunk)
    },
    flush() {
      onProgress(loaded, total || loaded)
    },
  }))
}

async function fetchCachedResponse(url: string): Promise<Response> {
  if (typeof caches !== 'undefined') {
    const cache = await caches.open(VM_ASSET_CACHE)
    const cached = await cache.match(url)
    if (cached?.ok) return cached
    const res = await fetch(url)
    if (!res.ok) throw new Error(`Failed to fetch ${url}: HTTP ${String(res.status)}`)
    const forCache = res.clone()
    void cache.put(url, forCache).catch(() => {})
    return res
  }
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Failed to fetch ${url}: HTTP ${String(res.status)}`)
  return res
}

export async function loadGoWasm(options: LoadGoWasmOptions): Promise<void> {
  const GoCtor = (globalThis as unknown as { Go?: GoRuntimeConstructor }).Go
  if (typeof GoCtor !== 'function') {
    throw new Error('wasm_exec.js did not install globalThis.Go')
  }

  const res = await fetchCachedResponse(options.url)
  const total = Number(res.headers.get('content-length') || options.expectedBytes || 0)
  const go = new GoCtor()

  let instance: WebAssembly.Instance
  const isGzipped = options.url.endsWith('.gz')
  if (isGzipped) {
    if (res.body !== null && typeof DecompressionStream === 'function') {
      const tracked = trackProgressStream(res.body, total, options.onProgress)
      const decompressed = tracked.pipeThrough(
        new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
      )
      const wasmRes = new Response(decompressed, {
        headers: { 'content-type': 'application/wasm' },
      })
      instance = (await WebAssembly.instantiateStreaming(wasmRes, go.importObject)).instance
    } else {
      const { gunzipSync } = await import('fflate')
      const gzBuf = new Uint8Array(await res.arrayBuffer())
      options.onProgress?.(gzBuf.byteLength, gzBuf.byteLength)
      const raw = gunzipSync(gzBuf)
      instance = (await WebAssembly.instantiate(raw, go.importObject)).instance
    }
  } else if (res.body !== null && typeof WebAssembly.instantiateStreaming === 'function') {
    const tracked = trackProgressStream(res.body, total, options.onProgress)
    const wasmRes = new Response(tracked, {
      headers: { 'content-type': 'application/wasm' },
    })
    instance = (await WebAssembly.instantiateStreaming(wasmRes, go.importObject)).instance
  } else {
    const buf = await res.arrayBuffer()
    options.onProgress?.(buf.byteLength, buf.byteLength)
    instance = (await WebAssembly.instantiate(buf, go.importObject)).instance
  }

  void go.run(instance).catch((err: unknown) => {
    options.onExitError?.(err)
  })
}
