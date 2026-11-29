/**
 * Browser-native `sharp` shim for the host Worker, backed by `createImageBitmap` + `OffscreenCanvas`.
 *
 * Upstream's `webworker-runtime` stubs `sharp` with `notImplementedFail`, which causes
 * `@deepseek-ai/dsh-attachment-local` (`detectImage` / `probeImage` / `normalizeImage` /
 * `readRequestImageFile`) to reject every image as `INVALID_IMAGE` — breaking `read_image` and
 * image attachments.
 *
 * Implements the subset of `sharp`'s API that `dsh-attachment-local` uses:
 * `metadata()`, `raw()`, `rotate()`, `toColourspace()`, `resize()`, `clone()`,
 * `jpeg()`, `webp()`, `png()`, and `toBuffer({ resolveWithObject })`.
 */
import { Buffer } from 'buffer'

type Format = 'png' | 'jpeg' | 'webp' | 'gif'

interface ResizeOptions {
  width?: number
  height?: number
  fit?: string
  withoutEnlargement?: boolean
}

interface EncodeOptions {
  quality?: number
  effort?: number
}

const MIME_FOR_FORMAT: Record<Format, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
}

function sniffFormat(bytes: Uint8Array): Format | undefined {
  if (bytes.byteLength >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'png'
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg'
  }
  if (bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'webp'
  }
  if (bytes.byteLength >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return 'gif'
  }
  return undefined
}

function sniffHasAlpha(bytes: Uint8Array, format: Format): boolean {
  if (format === 'jpeg') return false
  if (format === 'png') {
    // PNG IHDR color type at byte 25: 4 = grey+alpha, 6 = RGBA.
    if (bytes.byteLength > 25 && (bytes[25] === 4 || bytes[25] === 6)) return true
    // Indexed/grey/RGB PNGs can still carry transparency in a `tRNS` chunk.
    for (let i = 8; i + 8 < bytes.byteLength;) {
      const len = ((bytes[i]! << 24) | (bytes[i + 1]! << 16) | (bytes[i + 2]! << 8) | bytes[i + 3]!) >>> 0
      const type = String.fromCharCode(bytes[i + 4]!, bytes[i + 5]!, bytes[i + 6]!, bytes[i + 7]!)
      if (type === 'tRNS') return true
      if (type === 'IDAT' || type === 'IEND') break
      i += 12 + len
    }
    return false
  }
  if (format === 'webp' && bytes.byteLength >= 21) {
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!)
    if (chunk === 'VP8X') return (bytes[20]! & 0x10) !== 0
    if (chunk === 'VP8L') return true
    return false
  }
  return format === 'gif'
}

function toBytes(input: Uint8Array | ArrayBuffer): Uint8Array {
  if (input instanceof Uint8Array) return input
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  throw new TypeError('sharp: expected Uint8Array or ArrayBuffer input')
}

async function decodeBitmap(bytes: Uint8Array, format: Format): Promise<ImageBitmap> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const blob = new Blob([copy], { type: MIME_FOR_FORMAT[format] })
  return await createImageBitmap(blob)
}

function computeTargetDimensions(
  srcW: number,
  srcH: number,
  opts: ResizeOptions | undefined,
): { width: number; height: number } {
  if (opts === undefined || (opts.width === undefined && opts.height === undefined)) {
    return { width: srcW, height: srcH }
  }
  const maxW = opts.width
  const maxH = opts.height
  let scale = 1
  if (maxW !== undefined && maxH !== undefined) {
    scale = Math.min(maxW / srcW, maxH / srcH)
  } else if (maxW !== undefined) {
    scale = maxW / srcW
  } else if (maxH !== undefined) {
    scale = maxH / srcH
  }
  if (opts.withoutEnlargement !== false && scale > 1) scale = 1
  return {
    width: Math.max(1, Math.round(srcW * scale)),
    height: Math.max(1, Math.round(srcH * scale)),
  }
}

class BrowserSharp {
  private readonly bytes: Uint8Array
  private resizeOpts: ResizeOptions | undefined
  private outputFormat: Format | 'raw' | undefined
  private outputQuality = 80

  constructor(input: Uint8Array | ArrayBuffer) {
    this.bytes = toBytes(input)
  }

  clone(): BrowserSharp {
    const copy = new BrowserSharp(this.bytes)
    copy.resizeOpts = this.resizeOpts ? { ...this.resizeOpts } : undefined
    copy.outputFormat = this.outputFormat
    copy.outputQuality = this.outputQuality
    return copy
  }

  rotate(): this { return this }
  toColourspace(): this { return this }

  resize(widthOrOpts?: number | ResizeOptions, height?: number, options?: ResizeOptions): this {
    if (typeof widthOrOpts === 'object' && widthOrOpts !== null) {
      this.resizeOpts = { ...widthOrOpts }
    } else {
      this.resizeOpts = { ...options, ...(widthOrOpts !== undefined ? { width: widthOrOpts } : {}), ...(height !== undefined ? { height } : {}) }
    }
    return this
  }

  raw(): this { this.outputFormat = 'raw'; return this }
  png(): this { this.outputFormat = 'png'; return this }
  jpeg(opts?: EncodeOptions): this {
    this.outputFormat = 'jpeg'
    if (opts?.quality !== undefined) this.outputQuality = opts.quality
    return this
  }
  webp(opts?: EncodeOptions): this {
    this.outputFormat = 'webp'
    if (opts?.quality !== undefined) this.outputQuality = opts.quality
    return this
  }

  async metadata() {
    const format = sniffFormat(this.bytes)
    if (format === undefined) throw new Error('Input buffer contains unsupported image format')
    const bitmap = await decodeBitmap(this.bytes, format)
    try {
      const { width, height } = bitmap
      const hasAlpha = sniffHasAlpha(this.bytes, format)
      return {
        format,
        width,
        height,
        pages: 1,
        depth: 'uchar',
        space: 'srgb',
        channels: hasAlpha ? 4 : 3,
        hasAlpha,
        hasProfile: false,
      }
    } finally {
      bitmap.close()
    }
  }

  async toBuffer(options?: { resolveWithObject?: boolean }): Promise<unknown> {
    const srcFormat = sniffFormat(this.bytes)
    if (srcFormat === undefined) throw new Error('Input buffer contains unsupported image format')
    const bitmap = await decodeBitmap(this.bytes, srcFormat)
    let width: number
    let height: number
    let data: Uint8Array
    let format: string
    let channels = 4
    try {
      const dims = computeTargetDimensions(bitmap.width, bitmap.height, this.resizeOpts)
      width = dims.width
      height = dims.height
      const canvas = new OffscreenCanvas(width, height)
      const ctx = canvas.getContext('2d')
      if (ctx === null) throw new Error('sharp: 2d canvas context unavailable')
      ctx.drawImage(bitmap, 0, 0, width, height)
      if (this.outputFormat === 'raw') {
        const imageData = ctx.getImageData(0, 0, width, height)
        data = new Uint8Array(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength)
        format = 'raw'
        channels = 4
      } else {
        const targetFormat: Format = this.outputFormat ?? srcFormat
        const mime = MIME_FOR_FORMAT[targetFormat]
        const blob = await canvas.convertToBlob({
          type: mime,
          ...(targetFormat === 'jpeg' || targetFormat === 'webp' ? { quality: this.outputQuality / 100 } : {}),
        })
        data = new Uint8Array(await blob.arrayBuffer())
        format = sniffFormat(data) ?? targetFormat
        channels = format === 'jpeg' ? 3 : 4
      }
    } finally {
      bitmap.close()
    }
    const buffer = Buffer.from(data)
    if (options?.resolveWithObject) {
      return { data: buffer, info: { format, width, height, channels, premultiplied: false, size: buffer.byteLength } }
    }
    return buffer
  }
}

function sharp(input: Uint8Array | ArrayBuffer): BrowserSharp {
  return new BrowserSharp(input)
}

/** Callable CJS export (`require('sharp')(buf)`) that also satisfies ESM default interop (`mod.default`). */
export const sharpModule = Object.assign(sharp, { default: sharp, __esModule: true })
export default sharpModule
