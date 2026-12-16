import { fetchAsset } from './fetch-asset.ts'
/**
 * Streaming gzipped POSIX/ustar tar extractor shared by host WASM capability modules
 * (LibreOffice and FFmpeg on-demand fonts).
 */
import type { DownloadProgressTracker } from './fetch-progress.ts'

function decodeTarAscii(buf: Uint8Array, start: number, length: number): string {
  let end = start
  const limit = start + length
  while (end < limit && buf[end] !== 0) end += 1
  return new TextDecoder().decode(buf.subarray(start, end))
}

export async function extractTarStream(
  stream: ReadableStream<Uint8Array>,
  filter?: (name: string) => boolean,
): Promise<Map<string, Uint8Array>> {
  const entries = new Map<string, Uint8Array>()
  const headerBuf = new Uint8Array(512)
  let headerFill = 0
  let currentFile: Uint8Array | null = null
  let fileOffset = 0
  let padRemaining = 0
  let done = false

  const reader = stream.getReader()
  try {
    while (!done) {
      const { done: eof, value: chunk } = await reader.read()
      if (eof) break
      let pos = 0
      while (pos < chunk.byteLength && !done) {
        if (currentFile !== null) {
          const take = Math.min(currentFile.byteLength - fileOffset, chunk.byteLength - pos)
          currentFile.set(chunk.subarray(pos, pos + take), fileOffset)
          fileOffset += take
          pos += take
          if (fileOffset === currentFile.byteLength) currentFile = null
        } else if (padRemaining > 0) {
          const skip = Math.min(padRemaining, chunk.byteLength - pos)
          padRemaining -= skip
          pos += skip
        } else {
          const take = Math.min(512 - headerFill, chunk.byteLength - pos)
          headerBuf.set(chunk.subarray(pos, pos + take), headerFill)
          headerFill += take
          pos += take
          if (headerFill < 512) break
          headerFill = 0
          let allZero = true
          for (let i = 0; i < 512; i += 1) {
            if (headerBuf[i] !== 0) { allZero = false; break }
          }
          if (allZero) {
            done = true
            break
          }
          const rawName = decodeTarAscii(headerBuf, 0, 100)
          const prefix = decodeTarAscii(headerBuf, 345, 155)
          const name = (prefix ? `${prefix}/${rawName}` : rawName).replace(/^\.?\//, '')
          const size = Number.parseInt(decodeTarAscii(headerBuf, 124, 12).trim() || '0', 8)
          const typeFlag = headerBuf[156]!
          padRemaining = (512 - (size % 512)) % 512
          if ((typeFlag === 0 || typeFlag === 48) && (!filter || filter(name))) {
            const buf = new Uint8Array(size)
            entries.set(name, buf)
            if (size > 0) {
              currentFile = buf
              fileOffset = 0
            }
          } else {
            padRemaining += size
          }
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  return entries
}

export async function readTarGzArchive(
  url: string,
  tracker?: DownloadProgressTracker,
  filter?: (name: string) => boolean,
): Promise<Map<string, Uint8Array> | null> {
  if (url.startsWith('file://')) {
    const { createReadStream } = await import('node:fs')
    const { Readable } = await import('node:stream')
    const { fileURLToPath } = await import('node:url')
    try {
      const compressed = Readable.toWeb(createReadStream(fileURLToPath(url))) as ReadableStream<Uint8Array>
      const decompressed = compressed.pipeThrough(new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>)
      return await extractTarStream(decompressed, filter)
    } catch {
      return null
    }
  }
  try {
    const res = await fetchAsset(url, { cache: 'force-cache' })
    if (!res.ok || !res.body) {
      tracker?.addTotal(null)
      return null
    }
    const headerLen = res.headers.get('content-length')
    const contentLength = headerLen !== null && /^\d+$/.test(headerLen.trim()) ? Number(headerLen.trim()) : null
    tracker?.addTotal(contentLength)
    const metered = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        tracker?.addLoaded(chunk.byteLength)
        controller.enqueue(chunk)
      },
    }))
    const decompressed = metered.pipeThrough(new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>)
    return await extractTarStream(decompressed, filter)
  } catch {
    tracker?.addTotal(null)
    return null
  }
}
