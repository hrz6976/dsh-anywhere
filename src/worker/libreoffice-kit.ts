/**
 * Browser-native `@deepseek-ai/libreoffice-kit` shim backed by `reamkit`.
 *
 * Upstream's `webworker-runtime` stubs `@deepseek-ai/libreoffice-kit` with `unavailable`, so
 * sidebar preview of Word/PowerPoint files (`.doc`, `.docx`, `.ppt`, `.pptx`) fails with
 * "Office preview is unavailable". `reamkit` converts OOXML and legacy Office binaries to PDF
 * (and HTML/Markdown/SVG/DOCX/XLSX) in pure TypeScript with automatic font fallback, feeding
 * directly into the existing sidebar PDF previewer with zero COOP/COEP or native binary overhead.
 */
import { Ream } from 'reamkit'
import { requireActiveVfs } from '#dsh-runtime/storage/active.ts'
import type { MemoryVfs } from '#dsh-runtime/index.ts'

const encoder = new TextEncoder()

/** Typed conversion error matching `@deepseek-ai/libreoffice-kit`'s contract. */
export class ConversionError extends Error {
  constructor(readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ConversionError'
  }
}

type ReamTarget = 'pdf' | 'html' | 'md' | 'svg' | 'docx' | 'xlsx'

const TARGET_BY_EXT: Readonly<Record<string, ReamTarget>> = {
  pdf: 'pdf',
  html: 'html',
  htm: 'html',
  md: 'md',
  markdown: 'md',
  svg: 'svg',
  docx: 'docx',
  xlsx: 'xlsx',
}

function targetFormatFor(outputPath: string): ReamTarget | undefined {
  const dot = outputPath.lastIndexOf('.')
  if (dot === -1) return undefined
  return TARGET_BY_EXT[outputPath.slice(dot + 1).toLowerCase()]
}

async function convertFile(inputPath: string, outputPath: string, format: ReamTarget, signal?: AbortSignal): Promise<{ missingFonts: string[] }> {
  signal?.throwIfAborted()
  const vfs = requireActiveVfs() as MemoryVfs
  const input = vfs.readFileSync(inputPath) as Uint8Array
  let output: Uint8Array | string
  try {
    const doc = Ream.parse(input)
    output = await doc.convert(format) as Uint8Array | string
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    const code = /unrecognized|unsupported/i.test(message) ? 'unsupported-format' : 'invalid-document'
    throw new ConversionError(code, message, { cause })
  }
  signal?.throwIfAborted()
  const bytes = typeof output === 'string' ? encoder.encode(output) : output
  vfs.writeFileSync(outputPath, bytes)
  return { missingFonts: [] }
}

export async function discoverRuntime(): Promise<{ kind: string; version: string }> {
  return { kind: 'reamkit', version: '0.1' }
}

export async function createConverter() {
  return {
    async render(req: { inputPath: string; outputPath: string }, signal?: AbortSignal) {
      return await convertFile(req.inputPath, req.outputPath, 'pdf', signal)
    },
    async convert(req: { inputPath: string; outputPath: string }, signal?: AbortSignal) {
      const format = targetFormatFor(req.outputPath)
      if (format === undefined) {
        throw new ConversionError('unsupported-format', `Unsupported output format for '${req.outputPath}'.`)
      }
      return await convertFile(req.inputPath, req.outputPath, format, signal)
    },
    async recalculate() {
      throw new ConversionError('unsupported-format', 'Spreadsheet recalculation is not supported in browser mode.')
    },
    async renderImages() {
      throw new ConversionError('unavailable', 'Raster page rendering is not supported in browser mode.')
    },
    async close() {},
    async dispose() {},
  }
}
