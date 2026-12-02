/**
 * Host `@deepseek-ai/libreoffice-kit` adapter backed by the ephemeral Office sub-Worker.
 *
 * Keeps `dsh-host` (`worker.js`) completely free of `reamkit` (~1.6 MB) and LibreOffice WASM at idle,
 * while supporting full `render`, `convert`, `recalculate`, and `renderImages` when single-threaded
 * `soffice` WASM is deployed (falling back automatically to `reamkit` inside the sub-Worker otherwise).
 */
import { requireActiveVfs } from '#dsh-runtime/storage/active.ts'
import { writeSharedFile } from '../../vm/guest-paths.ts'
import { resolveOfficeSource, runOfficeWorker } from './index.ts'
import {
  CONVERSION_FORMATS,
  IMAGE_FORMATS,
  OfficeWorkerError,
  type Rectangle,
} from './runner.ts'

export { CONVERSION_FORMATS, IMAGE_FORMATS }
export { OfficeWorkerError as ConversionError }

export interface ConverterOptions {
  readonly timeoutMs?: number
  readonly maxInputBytes?: number
  readonly maxOutputBytes?: number
  readonly maxImageResolution?: number
  readonly resolveEnginePackage?: unknown
}

export interface RenderImagesRequest {
  readonly inputPath: string
  readonly outputDir: string
  readonly pages?: 'all' | readonly number[]
  readonly sheet?: string
  readonly range?: string
  readonly dpi?: number
  readonly maxPages?: number
  readonly maxPixels?: number
  readonly maxDimension?: number
}

export interface RenderedImage {
  readonly index: number
  readonly page?: number
  readonly sheet?: string
  readonly range?: string
  readonly rtl?: boolean
  readonly path: string
  readonly width: number
  readonly height: number
  readonly rectangle: Rectangle
  readonly byteLength: number
}

export interface RenderImagesResult {
  readonly schemaVersion: 1
  readonly backend: 'wasm'
  readonly rasterEngine: 'libreoffice' | 'pdfium'
  readonly source: 'saved'
  readonly inputPath: string
  readonly sourceSha256: string
  readonly dpi: number
  readonly pageCount: number
  readonly images: readonly RenderedImage[]
  readonly missingFonts: string[]
}

const encoder = new TextEncoder()

function extOf(path: string): string {
  const slash = path.lastIndexOf('/')
  const dot = path.lastIndexOf('.')
  return dot <= slash ? '' : path.slice(dot + 1).toLowerCase()
}

export async function discoverRuntime(): Promise<{ backend: 'wasm'; version: string }> {
  const source = await resolveOfficeSource()
  const res = await runOfficeWorker({ op: 'discover', source })
  return { backend: 'wasm', version: res.version }
}

export async function createConverter(options: ConverterOptions = {}) {
  const maxInputBytes = options.maxInputBytes ?? 64 * 1024 * 1024
  const maxOutputBytes = options.maxOutputBytes ?? 128 * 1024 * 1024
  const maxImageResolution = options.maxImageResolution ?? 144
  const timeoutMs = options.timeoutMs ?? 120_000
  let disposed = false

  async function runConvertOp(
    req: { inputPath: string; outputPath: string; sheet?: string },
    operation: 'render' | 'convert' | 'recalculate',
    signal?: AbortSignal,
  ): Promise<{ backend: 'wasm'; missingFonts: string[] }> {
    if (disposed) throw new OfficeWorkerError('unavailable', 'LibreOffice converter is disposed.')
    signal?.throwIfAborted()
    const extension = extOf(req.inputPath)
    const format = operation === 'render' ? 'pdf' : extOf(req.outputPath)
    if (!extension || !format) {
      throw new OfficeWorkerError('unsupported-format', `Missing file extension for '${req.inputPath}' -> '${req.outputPath}'.`)
    }
    if (operation === 'recalculate' && (!['xls', 'xlsx', 'ods'].includes(extension) || !['xlsx', 'ods'].includes(format))) {
      throw new OfficeWorkerError('unsupported-format', 'Recalculation requires XLS, XLSX, or ODS input and XLSX or ODS output.')
    }
    const [input, source] = await Promise.all([
      requireActiveVfs().promises.readFile(req.inputPath) as Promise<Uint8Array>,
      resolveOfficeSource(),
    ])
    if (input.byteLength === 0) {
      throw new OfficeWorkerError('invalid-document', 'Document must be a nonempty regular file.')
    }
    if (input.byteLength > maxInputBytes) {
      throw new OfficeWorkerError('input-too-large', 'Document exceeds maxInputBytes.')
    }
    signal?.throwIfAborted()
    const res = await runOfficeWorker(
      {
        op: 'convert',
        source,
        bytes: input,
        extension,
        format,
        recalculate: operation === 'recalculate',
        ...(req.sheet !== undefined ? { sheet: req.sheet } : {}),
        maxImageResolution,
        maxOutputBytes,
        timeoutMs,
      },
      { signal, transferInput: true },
    )
    signal?.throwIfAborted()
    await writeSharedFile(requireActiveVfs().promises, req.outputPath, res.output, { mkdirp: true })
    return { backend: 'wasm', missingFonts: res.missingFonts }
  }

  return {
    backend: 'wasm' as const,
    async render(req: { inputPath: string; outputPath: string }, signal?: AbortSignal) {
      return await runConvertOp(req, 'render', signal)
    },
    async convert(req: { inputPath: string; outputPath: string; sheet?: string }, signal?: AbortSignal) {
      return await runConvertOp(req, 'convert', signal)
    },
    async recalculate(req: { inputPath: string; outputPath: string }, signal?: AbortSignal) {
      return await runConvertOp(req, 'recalculate', signal)
    },
    async renderImages(req: RenderImagesRequest, signal?: AbortSignal): Promise<RenderImagesResult> {
      if (disposed) throw new OfficeWorkerError('unavailable', 'LibreOffice converter is disposed.')
      signal?.throwIfAborted()
      const extension = extOf(req.inputPath)
      if (!(IMAGE_FORMATS as readonly string[]).includes(extension)) {
        throw new OfficeWorkerError('unsupported-format', `Unsupported image input: ${extension}.`)
      }
      const [input, source] = await Promise.all([
        requireActiveVfs().promises.readFile(req.inputPath) as Promise<Uint8Array>,
        resolveOfficeSource(),
      ])
      if (input.byteLength === 0) {
        throw new OfficeWorkerError('invalid-document', 'Document must be a nonempty regular file.')
      }
      if (input.byteLength > maxInputBytes) {
        throw new OfficeWorkerError('input-too-large', 'Document exceeds maxInputBytes.')
      }
      const res = await runOfficeWorker(
        {
          op: 'renderImages',
          source,
          bytes: input,
          extension,
          ...(req.pages !== undefined ? { pages: req.pages } : {}),
          ...(req.sheet !== undefined ? { sheet: req.sheet } : {}),
          ...(req.range !== undefined ? { range: req.range } : {}),
          dpi: req.dpi ?? 144,
          maxPages: req.maxPages ?? 100,
          maxPixels: req.maxPixels ?? 16 * 1024 * 1024,
          maxDimension: req.maxDimension ?? 8192,
          maxOutputBytes,
          timeoutMs,
        },
        { signal, transferInput: true },
      )
      signal?.throwIfAborted()
      const outBase = req.outputDir.replace(/\/+$/, '')
      const images: RenderedImage[] = []
      for (const item of res.images) {
        const filePath = `${outBase}/${item.meta.fileName}`
        await writeSharedFile(requireActiveVfs().promises, filePath, item.png, { mode: 0o600, mkdirp: true })
        const { fileName: _fn, ...rest } = item.meta
        images.push({ ...rest, path: filePath })
      }
      const manifest: RenderImagesResult = {
        schemaVersion: 1,
        backend: 'wasm',
        rasterEngine: res.rasterEngine,
        source: 'saved',
        inputPath: req.inputPath,
        sourceSha256: res.sourceSha256,
        dpi: res.dpi,
        pageCount: res.pageCount,
        images,
        missingFonts: res.missingFonts,
      }
      await writeSharedFile(requireActiveVfs().promises, `${outBase}/manifest.json`, encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`), { mode: 0o600, mkdirp: true })
      return manifest
    },
    async close() {
      disposed = true
    },
    async dispose() {
      disposed = true
    },
  }
}
