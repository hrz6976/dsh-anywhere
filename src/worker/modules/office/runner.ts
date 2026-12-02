/**
 * Ephemeral Office conversion, recalculation, and direct PNG rasterization runner.
 *
 * Engine selection inside the disposable `office-worker.js` sub-Worker:
 * 1. Single-threaded `dsh-libreoffice-kit` WASM (`USE_PTHREADS=0`, zero `SharedArrayBuffer`,
 *    `128–153 MiB` linear heap on Calc/Impress) when `libreoffice.<hash>.tar.gz` is available:
 *    full LibreOffice Writer, Calc (`recalculate`), Impress, and PDFium `renderImages`.
 * 2. Pure-TS `reamkit` fallback when WASM assets are not deployed: zero-download conversion
 *    of `.doc`/`.docx`/`.ppt`/`.pptx`/`.xls`/`.xlsx` to `pdf`/`html`/`md`/`svg`/`docx`/`xlsx`.
 */
import { zlibSync } from 'fflate'
import {
  DownloadProgressTracker,
  readResponseBytes,
  type ProgressCallback,
} from '../../vm/fetch-progress.ts'

export type OfficeErrorCode =
  | 'input-too-large'
  | 'output-too-large'
  | 'invalid-document'
  | 'unsupported-format'
  | 'invalid-output'
  | 'timeout'
  | 'unavailable'
  | 'failed'

export class OfficeWorkerError extends Error {
  readonly code: OfficeErrorCode

  constructor(code: OfficeErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.code = code
    this.name = 'ConversionError'
  }
}

export const CONVERSION_FORMATS = [
  { inputs: ['doc', 'docx', 'odt'], outputs: ['pdf', 'docx', 'odt', 'txt'] },
  { inputs: ['xls', 'xlsx', 'ods'], outputs: ['pdf', 'xlsx', 'ods', 'csv'] },
  { inputs: ['ppt', 'pptx', 'odp'], outputs: ['pdf', 'pptx', 'odp'] },
] as const

export const IMAGE_FORMATS = ['doc', 'docx', 'odt', 'xls', 'xlsx', 'ods', 'ppt', 'pptx', 'odp', 'pdf'] as const

const TWIPS_PER_CSS_PIXEL = 15
const MAX_TILE_PIXELS = 16 * 1024 * 1024
const MAX_COLUMN = 16383
const MAX_ROW = 1048575

export interface Rectangle {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface RenderedImageMeta {
  readonly index: number
  readonly page?: number
  readonly sheet?: string
  readonly range?: string
  readonly rtl?: boolean
  readonly fileName: string
  readonly width: number
  readonly height: number
  readonly rectangle: Rectangle
  readonly byteLength: number
}

export interface OfficeWasmSource {
  readonly archiveUrl: string
  readonly version: string
  readonly fontArchiveUrl: string
  readonly fontArchiveSha256: string
}

export type OfficeJobRequest =
  | {
    readonly op: 'discover'
    readonly source: OfficeWasmSource | null
  }
  | {
    readonly op: 'convert'
    readonly source: OfficeWasmSource | null
    readonly bytes: Uint8Array
    readonly extension: string
    readonly format: string
    readonly recalculate: boolean
    readonly sheet?: string
    readonly maxImageResolution?: number
    readonly maxOutputBytes?: number
    readonly timeoutMs?: number
  }
  | {
    readonly op: 'renderImages'
    readonly source: OfficeWasmSource | null
    readonly bytes: Uint8Array
    readonly extension: string
    readonly pages?: 'all' | readonly number[]
    readonly sheet?: string
    readonly range?: string
    readonly dpi: number
    readonly maxPages: number
    readonly maxPixels: number
    readonly maxDimension: number
    readonly maxOutputBytes: number
    readonly timeoutMs: number
  }

export type OfficeJobResponse =
  | {
    readonly op: 'discover'
    readonly backend: 'wasm' | 'reamkit'
    readonly version: string
    readonly wasmAvailable: boolean
  }
  | {
    readonly op: 'convert'
    readonly backend: 'wasm' | 'reamkit'
    readonly output: Uint8Array
    readonly missingFonts: string[]
  }
  | {
    readonly op: 'renderImages'
    readonly backend: 'wasm'
    readonly rasterEngine: 'libreoffice' | 'pdfium'
    readonly sourceSha256: string
    readonly dpi: number
    readonly pageCount: number
    readonly images: Array<{ readonly meta: RenderedImageMeta; readonly png: Uint8Array }>
    readonly missingFonts: string[]
  }

interface PrebuildFontFace {
  readonly file: string
  readonly family: string
}

interface PrebuildManifest {
  readonly version?: string
  readonly status?: string
  readonly engine?: {
    readonly kind?: string
    readonly programDirectory?: string
    readonly metadata: string
    readonly loader: string
    readonly wasm: string
    readonly data: string
    readonly fontFaces: readonly PrebuildFontFace[]
  }
}

interface EmscriptenFs {
  mkdirTree(path: string): void
  writeFile(path: string, data: Uint8Array): void
  analyzePath(path: string): { exists: boolean }
  stat(path: string): { mode: number; size: number }
  isFile(mode: number): boolean
  readFile(path: string): Uint8Array
}

interface LokWasmModule {
  readonly HEAPU32: Uint32Array
  readonly FS: EmscriptenFs
  readonly ENV: Record<string, string>
  ccall(name: string, returnType: string | null, argTypes: string[], args: unknown[]): number
  UTF8ToString(pointer: number): string
  readonly PThread?: { terminateAllThreads?: () => void }
}

type LokFactory = (overrides: Record<string, unknown>) => Promise<LokWasmModule>

interface LoadedFontAsset {
  readonly name: string
  readonly family: string
  readonly bytes: Uint8Array
}

interface LoadedWasmAssets {
  readonly version: string
  readonly programDirectory: string
  readonly metadataLocation: string
  readonly factory: LokFactory
  readonly wasmModule: WebAssembly.Module
  readonly dataBuffer: ArrayBuffer
  readonly fonts: ReadonlyArray<LoadedFontAsset>
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  let c = value
  for (let bit = 0; bit < 8; bit += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function pngChunk(type: string, bytes: Uint8Array): Uint8Array {
  const output = new Uint8Array(bytes.length + 12)
  const view = new DataView(output.buffer)
  view.setUint32(0, bytes.length)
  output.set(new TextEncoder().encode(type), 4)
  output.set(bytes, 8)
  let crc = 0xffffffff
  for (let i = 4; i < output.length - 4; i += 1) crc = CRC_TABLE[(crc ^ output[i]!) & 255]! ^ (crc >>> 8)
  view.setUint32(output.length - 4, (crc ^ 0xffffffff) >>> 0)
  return output
}

function encodePng(width: number, height: number, rgba: Uint8Array | Uint8ClampedArray): Uint8Array {
  const header = new Uint8Array(13)
  const view = new DataView(header.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  header[8] = 8
  header[9] = 6
  const scanlines = new Uint8Array(height * (width * 4 + 1))
  for (let y = 0; y < height; y += 1) {
    const src = y * width * 4
    const dst = y * (width * 4 + 1)
    scanlines[dst] = 1
    for (let x = 0; x < width * 4; x += 1) {
      scanlines[dst + 1 + x] = rgba[src + x]! - (x < 4 ? 0 : rgba[src + x - 4]!)
    }
  }
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlibSync(scanlines, { level: 6 })),
    pngChunk('IEND', new Uint8Array()),
  ]
  const total = parts.reduce((s, p) => s + p.byteLength, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

function decodeTarAscii(buf: Uint8Array, start: number, length: number): string {
  let end = start
  const limit = start + length
  while (end < limit && buf[end] !== 0) end += 1
  return new TextDecoder().decode(buf.subarray(start, end))
}

async function extractTarStream(stream: ReadableStream<Uint8Array>): Promise<Map<string, Uint8Array>> {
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
          if (typeFlag === 0 || typeFlag === 48) {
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

async function readTarGzArchive(url: string, tracker?: DownloadProgressTracker): Promise<Map<string, Uint8Array> | null> {
  if (url.startsWith('file://')) {
    const { createReadStream } = await import('node:fs')
    const { Readable } = await import('node:stream')
    const { fileURLToPath } = await import('node:url')
    try {
      const compressed = Readable.toWeb(createReadStream(fileURLToPath(url))) as ReadableStream<Uint8Array>
      const decompressed = compressed.pipeThrough(new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>)
      return await extractTarStream(decompressed)
    } catch {
      return null
    }
  }
  try {
    const res = await fetch(url, { cache: 'force-cache' })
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
    return await extractTarStream(decompressed)
  } catch {
    tracker?.addTotal(null)
    return null
  }
}

function resolveAssetUrl(baseUrl: string, rel: string): string {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  return new URL(rel.replace(/^\/+/, ''), normalizedBase).href
}

async function readUrlBytes(url: string, tracker?: DownloadProgressTracker): Promise<Uint8Array | null> {
  if (url.startsWith('file://')) {
    const { readFile } = await import('node:fs/promises')
    const { fileURLToPath } = await import('node:url')
    try {
      return new Uint8Array(await readFile(fileURLToPath(url)))
    } catch {
      return null
    }
  }
  try {
    const res = await fetch(url)
    if (!res.ok) {
      tracker?.addTotal(null)
      return null
    }
    return await readResponseBytes(res, tracker)
  } catch {
    tracker?.addTotal(null)
    return null
  }
}

async function evaluateCjsLoader(codeText: string, loaderName: string): Promise<LokFactory> {
  const isBrowserWorker = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope
  const nodeRequire = !isBrowserWorker
    ? (await import('node:module')).createRequire(import.meta.url)
    : undefined
  const mod = { exports: {} as unknown }
  const fn = new Function('module', 'exports', 'require', '__filename', '__dirname', codeText) as (
    m: { exports: unknown },
    e: unknown,
    r: unknown,
    f: string,
    d: string,
  ) => void
  fn(mod, mod.exports, nodeRequire, loaderName, '.')
  if (typeof mod.exports !== 'function') {
    throw new Error(`soffice loader ${loaderName} did not export a factory function`)
  }
  return mod.exports as LokFactory
}

let cachedSourceKey: string | null = null
let cachedAssetsPromise: Promise<LoadedWasmAssets | null> | null = null

async function probeWasmSource(source: OfficeWasmSource | null): Promise<string | null> {
  if (!source?.archiveUrl) return null
  if (source.archiveUrl.startsWith('file://')) {
    const { existsSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')
    return existsSync(fileURLToPath(source.archiveUrl)) ? source.version : null
  }
  try {
    const res = await fetch(source.archiveUrl, { method: 'HEAD', cache: 'force-cache' })
    return res.ok ? source.version : null
  } catch {
    return null
  }
}

async function loadWasmAssets(source: OfficeWasmSource | null, onProgress?: ProgressCallback): Promise<LoadedWasmAssets | null> {
  if (!source?.archiveUrl) return null
  const key = `${source.archiveUrl}|${source.fontArchiveUrl}`
  if (cachedAssetsPromise !== null && cachedSourceKey === key) return await cachedAssetsPromise
  cachedSourceKey = key
  cachedAssetsPromise = (async () => {
    const tracker = source.archiveUrl.startsWith('file://')
      ? undefined
      : new DownloadProgressTracker('[office]', 'LibreOffice runtime', onProgress, {
        expectedResponses: 2,
      })
    tracker?.start()
    const [archive, fontArchive] = await Promise.all([
      readTarGzArchive(source.archiveUrl, tracker),
      readUrlBytes(source.fontArchiveUrl, tracker),
    ])
    if (archive === null) return null

    const rawManifest = archive.get('libreoffice.json')
    if (!rawManifest) return null
    let manifest: PrebuildManifest
    try {
      manifest = JSON.parse(new TextDecoder().decode(rawManifest)) as PrebuildManifest
    } catch {
      return null
    }
    if (manifest.status !== 'built' || manifest.engine?.kind !== 'wasm') return null
    const eng = manifest.engine
    const loaderBytes = archive.get(eng.loader)
    const wasmBytes = archive.get(eng.wasm)
    const dataBytes = archive.get(eng.data)
    const metadataBytes = archive.get(eng.metadata)
    if (!loaderBytes || !wasmBytes || !dataBytes || !metadataBytes) return null

    tracker?.initializing()
    const [factory, wasmModule] = await Promise.all([
      evaluateCjsLoader(new TextDecoder().decode(loaderBytes), eng.loader),
      WebAssembly.compile(wasmBytes as Uint8Array<ArrayBuffer>),
    ])

    if (!fontArchive || await sha256Hex(fontArchive) !== source.fontArchiveSha256) {
      throw new OfficeWorkerError('unavailable', 'Shared font archive is missing or has an invalid checksum.')
    }
    const fontStream = new Blob([fontArchive as Uint8Array<ArrayBuffer>]).stream()
      .pipeThrough(new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>)
    const fontEntries = await extractTarStream(fontStream)
    const fonts = eng.fontFaces.map(({ file, family }) => {
      const name = file.slice(file.lastIndexOf('/') + 1)
      const bytes = fontEntries.get('usr/share/fonts/dsh/' + name)
      if (!bytes?.length) throw new OfficeWorkerError('unavailable', 'Missing shared font: ' + name)
      return { name, family, bytes }
    })

    const isBrowserWorker = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope
    let metadataLocation: string
    if (isBrowserWorker) {
      metadataLocation = URL.createObjectURL(new Blob([metadataBytes as Uint8Array<ArrayBuffer>], { type: 'application/json' }))
    } else {
      const { writeFile } = await import('node:fs/promises')
      const { tmpdir } = await import('node:os')
      const { join } = await import('node:path')
      metadataLocation = join(tmpdir(), `dsh-libreoffice-data-${String(process.pid)}.metadata`)
      await writeFile(metadataLocation, metadataBytes)
    }

    const dataBuffer = dataBytes.buffer.slice(dataBytes.byteOffset, dataBytes.byteOffset + dataBytes.byteLength) as ArrayBuffer
    return {
      version: manifest.version ?? source.version,
      programDirectory: eng.programDirectory ?? '/instdir/program',
      metadataLocation,
      factory,
      wasmModule,
      dataBuffer,
      fonts,
    }
  })()
  cachedAssetsPromise.catch(() => {
    if (cachedSourceKey === key) {
      cachedAssetsPromise = null
      cachedSourceKey = null
    }
  })
  return await cachedAssetsPromise
}

interface LokFontMatchRequest {
  readonly family?: string
  readonly style?: string
  readonly weight?: number
  readonly italic?: number
  readonly width?: number
  readonly pitch?: number
  readonly language?: string
  readonly codePoints?: readonly number[]
}

function normalizeFontKey(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[\s_\-'"()]/g, '')
}

function inferFontFamilyFromFileName(file: string): string {
  const base = file.slice(file.lastIndexOf('/') + 1).toLowerCase()
  if (base.startsWith('carlito')) return 'Carlito'
  if (base.startsWith('caladea')) return 'Caladea'
  if (base.startsWith('liberationsansnarrow')) return 'Liberation Sans Narrow'
  if (base.startsWith('liberationsans')) return 'Liberation Sans'
  if (base.startsWith('liberationserif')) return 'Liberation Serif'
  if (base.startsWith('liberationmono')) return 'Liberation Mono'
  if (base.startsWith('opens___')) return 'OpenSymbol'
  if (base.startsWith('notosanssc')) return 'Noto Sans SC'
  if (base.startsWith('notoserifsc')) return 'Noto Serif SC'
  if (base.startsWith('lxgwwenkai')) return 'LXGW WenKai'
  if (base.startsWith('dejavusansmono')) return 'DejaVu Sans Mono'
  if (base.startsWith('dejavuserif')) return 'DejaVu Serif'
  return 'DejaVu Sans'
}

const FONT_SUBSTITUTION_PAIRS: ReadonlyArray<readonly [readonly string[], string]> = [
  [['Calibri', 'Calibri Light', 'Aptos', 'Aptos Narrow', 'Aptos Display', 'Carlito'], 'Carlito'],
  [['Cambria', 'Cambria Math', 'Caladea'], 'Caladea'],
  [['Arial Narrow', 'Liberation Sans Narrow'], 'Liberation Sans Narrow'],
  [['Arial', 'Helvetica', 'Helvetica Neue', 'Segoe UI', 'Tahoma', 'Verdana', 'Liberation Sans'], 'Liberation Sans'],
  [['Times New Roman', 'Times', 'Georgia', 'Liberation Serif'], 'Liberation Serif'],
  [['Courier New', 'Courier', 'Consolas', 'Menlo', 'Monaco', 'Liberation Mono'], 'Liberation Mono'],
  [['Symbol', 'Wingdings', 'Wingdings 2', 'Wingdings 3', 'Webdings', 'OpenSymbol'], 'OpenSymbol'],
  [
    [
      '微软雅黑', 'Microsoft YaHei', 'Microsoft YaHei UI', 'Microsoft JhengHei', 'Microsoft JhengHei UI',
      '等线', 'DengXian', '等线 Light', 'DengXian Light',
      '黑体', 'SimHei', 'PingFang SC', '苹方-简', 'Heiti SC', 'STHeiti', '华文细黑', '华文黑体',
      'Source Han Sans SC', 'Noto Sans CJK SC', '思源黑体', 'Noto Sans SC',
    ],
    'Noto Sans SC',
  ],
  [
    [
      '宋体', 'SimSun', 'NSimSun', '新宋体', 'Songti SC', 'STSong', '华文宋体',
      '仿宋', 'FangSong', '仿宋_GB2312', 'FangSong_GB2312', 'STFangsong', '华文仿宋',
      'Source Han Serif SC', 'Noto Serif CJK SC', '思源宋体', 'Noto Serif SC',
    ],
    'Noto Serif SC',
  ],
  [
    ['楷体', 'KaiTi', '楷体_GB2312', 'KaiTi_GB2312', 'Kaiti SC', 'STKaiti', '华文楷体', '霞鹜文楷', 'LXGW WenKai'],
    'LXGW WenKai',
  ],
]

const NORMALIZED_SUBSTITUTIONS: ReadonlyMap<string, string> = new Map(
  FONT_SUBSTITUTION_PAIRS.flatMap(([aliases, target]) => aliases.map(a => [normalizeFontKey(a), target] as const)),
)

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function profileXml(): string {
  const nodes: string[] = []
  const seen = new Set<string>()
  for (const [aliases, target] of FONT_SUBSTITUTION_PAIRS) {
    for (const alias of aliases) {
      const key = alias.toLowerCase()
      if (key === target.toLowerCase() || seen.has(key)) continue
      seen.add(key)
      nodes.push(
        `<node oor:name="${escapeXml(key)}" oor:op="replace">`
        + `<prop oor:name="ReplaceFont" oor:op="fuse"><value>${escapeXml(target)}</value></prop>`
        + `<prop oor:name="Always" oor:op="fuse"><value>true</value></prop>`
        + `<prop oor:name="OnScreenOnly" oor:op="fuse"><value>false</value></prop>`
        + `</node>`,
      )
    }
  }
  return `<?xml version="1.0" encoding="UTF-8"?><oor:items xmlns:oor="http://openoffice.org/2001/registry"><item oor:path="/org.openoffice.Office.Calc/Input"><prop oor:name="WarnActiveSheet" oor:op="fuse"><value>false</value></prop></item><item oor:path="/org.openoffice.VCL/FontSubstitutions/en">${nodes.join('')}</item></oor:items>\n`
}

export function fontsConfXml(fontDir = '/dsh-fonts', cacheDir = '/dsh/font-cache'): string {
  const rules: string[] = []
  for (const [aliases, target] of FONT_SUBSTITUTION_PAIRS) {
    for (const alias of aliases) {
      if (alias.toLowerCase() === target.toLowerCase()) continue
      rules.push(`<alias><family>${escapeXml(alias)}</family><accept><family>${escapeXml(target)}</family></accept></alias>`)
    }
  }
  rules.push(
    '<alias><family>sans-serif</family><accept><family>Liberation Sans</family><family>Carlito</family><family>DejaVu Sans</family><family>Noto Sans SC</family><family>OpenSymbol</family></accept></alias>',
    '<alias><family>serif</family><accept><family>Liberation Serif</family><family>Caladea</family><family>DejaVu Serif</family><family>Noto Serif SC</family><family>OpenSymbol</family></accept></alias>',
    '<alias><family>monospace</family><accept><family>Liberation Mono</family><family>DejaVu Sans Mono</family><family>Noto Sans SC</family><family>OpenSymbol</family></accept></alias>',
  )
  return `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig><dir>${fontDir}</dir><cachedir>${cacheDir}</cachedir>${rules.join('')}</fontconfig>`
}

function isCjkCodePoint(cp: number): boolean {
  return (cp >= 0x2e80 && cp <= 0x9fff)
    || (cp >= 0x3400 && cp <= 0x4dbf)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xff00 && cp <= 0xffef)
    || (cp >= 0x20000 && cp <= 0x2fa1f)
    || (cp >= 0x3000 && cp <= 0x303f)
}

function looksLikeCjkFamilyName(name: string): boolean {
  for (const ch of name) {
    if (isCjkCodePoint(ch.codePointAt(0) ?? 0)) return true
  }
  return /(?:cjk|han|hei|song|ming|kai|fangsong|yahei|dengxian|pingfang|wenkai|gothic|mincho)/i.test(name)
}

function engineError(module: LokWasmModule, office: number): OfficeWorkerError {
  const ptr = module.ccall('dsh_lok_error', 'number', ['number'], [office])
  if (!ptr) return new OfficeWorkerError('failed', 'LibreOffice WASM operation failed.')
  try {
    const msg = module.UTF8ToString(ptr)
    const lower = msg.toLowerCase()
    const code: OfficeErrorCode = lower.includes('password') || lower.includes('corrupt') || lower.includes('load')
      ? 'invalid-document'
      : 'failed'
    return new OfficeWorkerError(code, msg)
  } finally {
    module.ccall('free', null, ['number'], [ptr])
  }
}

export function validateOutputBytes(bytes: Uint8Array, format: string): void {
  if (format === 'pdf' && new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-') {
    throw new OfficeWorkerError('invalid-output', 'Converter did not produce a valid PDF header.')
  }
  if (
    ['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'].includes(format)
    && (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 3 || bytes[3] !== 4)
  ) {
    throw new OfficeWorkerError('invalid-output', `Converter did not produce a valid ${format} ZIP container.`)
  }
}

interface LokSession {
  readonly module: LokWasmModule
  readonly office: number
  readonly document: number
  readonly pdf: boolean
  idle(): Promise<void>
}

async function withLokSession<T>(
  assets: LoadedWasmAssets,
  bytes: Uint8Array,
  extension: string,
  timeoutMs: number,
  use: (session: LokSession) => Promise<T> | T,
): Promise<T> {
  const pdf = extension === 'pdf'
  if (pdf && new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-') {
    throw new OfficeWorkerError('invalid-document', 'Input does not contain a PDF header.')
  }

  let idleReady = false
  let fatal = false
  let module: LokWasmModule | undefined
  let office = 0
  let document = 0
  const fontsByFamily = new Map<string, LoadedFontAsset[]>()
  for (const f of assets.fonts) {
    const bucket = fontsByFamily.get(f.family) ?? []
    bucket.push(f)
    fontsByFamily.set(f.family, bucket)
  }
  const mountedFontPaths = new Map<string, string>()
  const resolveCache = new Map<string, Array<{ path: string; family: string }>>()
  let memFs: EmscriptenFs | undefined

  function mountFamily(family: string): Array<{ path: string; family: string }> {
    const list = fontsByFamily.get(family)
    if (!list || !memFs) return []
    const records: Array<{ path: string; family: string }> = []
    for (const f of list) {
      let p = mountedFontPaths.get(f.name)
      if (p === undefined) {
        p = `/dsh-fonts/${f.name}`
        memFs.writeFile(p, f.bytes)
        mountedFontPaths.set(f.name, p)
      }
      records.push({ path: p, family: f.family })
    }
    return records
  }

  function resolveFontFaces(req?: LokFontMatchRequest): Array<{ path: string; family: string }> {
    const cacheKey = JSON.stringify(req ?? {})
    const hit = resolveCache.get(cacheKey)
    if (hit !== undefined) return hit

    const orderedFamilies: string[] = []
    const addFamily = (fam: string) => {
      if (fontsByFamily.has(fam) && !orderedFamilies.includes(fam)) orderedFamilies.push(fam)
    }

    const rawFamilies = (req?.family ?? '').split(';').map(s => s.trim()).filter(Boolean)
    const lang = (req?.language ?? '').toLowerCase()
    const codePoints = req?.codePoints ?? []
    const needsCjk = codePoints.some(isCjkCodePoint) || /^(?:zh|ja|ko)\b/.test(lang)

    for (const raw of rawFamilies) {
      const exactKey = normalizeFontKey(raw)
      for (const installedFam of fontsByFamily.keys()) {
        if (normalizeFontKey(installedFam) === exactKey) addFamily(installedFam)
      }
      const mapped = NORMALIZED_SUBSTITUTIONS.get(exactKey)
      if (mapped !== undefined) {
        addFamily(mapped)
      } else if (looksLikeCjkFamilyName(raw)) {
        addFamily(/(?:song|ming|serif|fang)/i.test(raw) ? 'Noto Serif SC' : /(?:kai)/i.test(raw) ? 'LXGW WenKai' : 'Noto Sans SC')
      }
    }

    if (needsCjk) {
      addFamily('Noto Sans SC')
      addFamily('Noto Serif SC')
    }

    if (req?.pitch === 1 || rawFamilies.some(f => /mono|courier|consolas|code/i.test(f))) {
      addFamily('Liberation Mono')
      addFamily('DejaVu Sans Mono')
    } else if (rawFamilies.some(f => /serif|times|cambria|georgia|song|ming/i.test(f))) {
      addFamily('Liberation Serif')
      addFamily('Caladea')
      addFamily('DejaVu Serif')
    } else {
      addFamily('Carlito')
      addFamily('Liberation Sans')
      addFamily('DejaVu Sans')
    }

    if (codePoints.length > 0) {
      addFamily('OpenSymbol')
      addFamily('DejaVu Sans')
      if (needsCjk) addFamily('LXGW WenKai')
    }

    if (orderedFamilies.length === 0) {
      for (const fam of fontsByFamily.keys()) addFamily(fam)
    }

    const out: Array<{ path: string; family: string }> = []
    for (const fam of orderedFamilies) {
      for (const rec of mountFamily(fam)) out.push(rec)
    }
    resolveCache.set(cacheKey, out)
    return out
  }

  try {
    module = await assets.factory({
      noInitialRun: true,
      dshOnCallback(type: number, payload: string) {
        if (type !== 16) return
        try {
          const parsed = JSON.parse(payload) as { commandName?: string; idleID?: string }
          if (parsed.commandName === '.uno:ReportWhenIdle' && parsed.idleID === 'node-raster') idleReady = true
        } catch {
          // Non-JSON LOK notifications do not affect idle barrier.
        }
      },
      instantiateWasm(imports: WebAssembly.Imports, receiveInstance: (instance: WebAssembly.Instance) => void) {
        WebAssembly.instantiate(assets.wasmModule, imports).then(
          instance => { receiveInstance(instance) },
          err => { throw err },
        )
        return {}
      },
      getPreloadedPackage: () => assets.dataBuffer,
      locateFile(name: string) {
        if (name === 'soffice.data.js.metadata') return assets.metadataLocation
        return name
      },
      dshResolveSystemFontFaces(req: LokFontMatchRequest) {
        return resolveFontFaces(req)
      },
      dshResolveSystemFonts(req: LokFontMatchRequest) {
        return resolveFontFaces(req).map(r => r.path)
      },
      preRun: [
        (mod: LokWasmModule) => {
          memFs = mod.FS
          for (const p of ['/dsh/profile/user', '/dsh/font-cache', '/dsh-fonts', '/usr/share/fonts/dsh-pdfium']) {
            mod.FS.mkdirTree(p)
          }
          const enc = new TextEncoder()
          mod.FS.writeFile('/dsh/profile/user/registrymodifications.xcu', enc.encode(profileXml()))
          mod.FS.writeFile('/dsh/fonts.conf', enc.encode(fontsConfXml()))
          Object.assign(mod.ENV, {
            HOME: '/dsh/profile',
            TMPDIR: '/tmp',
            FONTCONFIG_FILE: '/dsh/fonts.conf',
            LOK_HOST_ALLOWLIST: '^$',
          })
          if (pdf) {
            for (const font of assets.fonts) {
              mod.FS.writeFile(`/usr/share/fonts/dsh-pdfium/${font.name}`, font.bytes)
            }
          } else {
            // Seed default metric-compatible Western + Symbol faces; CJK & other families mount on demand via dshResolveSystemFontFaces.
            mountFamily('Carlito')
            mountFamily('Liberation Sans')
            mountFamily('OpenSymbol')
            if (mountedFontPaths.size === 0 && assets.fonts[0]) {
              mountFamily(assets.fonts[0].family)
            }
          }
        },
      ],
      onAbort() { fatal = true },
      print() {},
      printErr() {},
    })

    const inst = module
    if (pdf) {
      const ptr = inst.ccall('malloc', 'number', ['number'], [bytes.byteLength])
      if (!ptr) throw engineError(inst, 0)
      try {
        new Uint8Array(inst.HEAPU32.buffer).set(bytes, ptr)
        document = inst.ccall('dsh_pdf_open', 'number', ['number', 'number', 'string'], [ptr, bytes.byteLength, ''])
      } finally {
        inst.ccall('free', null, ['number'], [ptr])
      }
      if (!document) throw engineError(inst, 0)
    } else {
      const inputPath = `/dsh/document.${extension}`
      inst.FS.writeFile(inputPath, bytes)
      office = inst.ccall('dsh_lok_initialize', 'number', ['string', 'string'], [assets.programDirectory, 'file:///dsh/profile'])
      if (!office) throw engineError(inst, 0)
      document = inst.ccall(
        'dsh_lok_document_load',
        'number',
        ['number', 'string', 'string'],
        [office, `file://${inputPath}`, 'Batch=true,EnableMacrosExecution=false'],
      )
      if (!document) throw engineError(inst, office)
    }

    return await use({
      module: inst,
      office,
      document,
      pdf,
      async idle() {
        if (pdf) return
        idleReady = false
        if (
          !inst.ccall(
            'dsh_lok_document_command',
            'number',
            ['number', 'string', 'string'],
            [document, '.uno:ReportWhenIdle', '{"idleID":{"type":"string","value":"node-raster"}}'],
          )
        ) {
          throw engineError(inst, office)
        }
        const deadline = performance.now() + timeoutMs
        while (!idleReady) {
          for (let i = 0; i < 8 && !idleReady; i += 1) {
            const pending = inst.ccall('dsh_lok_pump', 'number', [], [])
            if (pending < 0) throw engineError(inst, office)
            if (!pending) break
          }
          if (performance.now() > deadline) {
            throw new OfficeWorkerError('timeout', 'LibreOffice did not reach its raster idle barrier.')
          }
          if (!idleReady) await new Promise(resolve => setTimeout(resolve, 0))
        }
      },
    })
  } catch (err) {
    fatal ||= err instanceof WebAssembly.RuntimeError
    throw err
  } finally {
    if (module && !fatal) {
      if (document) {
        try {
          module.ccall(pdf ? 'dsh_pdf_destroy' : 'dsh_lok_document_destroy', 'number', ['number'], [document])
        } catch {
          fatal = true
        }
      }
      if (office && !fatal) {
        try { module.ccall('dsh_lok_destroy', 'number', ['number'], [office]) } catch { /* ignore */ }
      }
    }
    try { module?.PThread?.terminateAllThreads?.() } catch { /* single-threaded build has no PThread */ }
  }
}

interface EnginePage {
  readonly width: number
  readonly height: number
  readonly x: number
  readonly y: number
  readonly part: number
}

interface CellRange {
  readonly firstColumn: number
  readonly firstRow: number
  readonly lastColumn: number
  readonly lastRow: number
}

interface DimensionData {
  readonly sizes: string
  readonly hidden: string
  readonly filtered: string
}

interface SheetGeometry {
  readonly columns: DimensionData
  readonly rows: DimensionData
}

interface SheetPartInfo {
  readonly name: string
  readonly visible: number
  readonly rtllayout: number
  readonly lastcolumn: number
  readonly lastrow: number
}

function colName(index: number): string {
  let name = ''
  for (let v = index + 1; v > 0; v = Math.floor((v - 1) / 26)) {
    name = String.fromCharCode(65 + ((v - 1) % 26)) + name
  }
  return name
}

function formatRangeName(r: CellRange): string {
  return `${colName(r.firstColumn)}${String(r.firstRow + 1)}:${colName(r.lastColumn)}${String(r.lastRow + 1)}`
}

function parseCellRange(value: string): CellRange {
  const m = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})(?::\$?([A-Z]{1,3})\$?([1-9]\d{0,6}))?$/i.exec(value)
  if (!m) throw new OfficeWorkerError('invalid-document', 'range must be an A1 cell or rectangle without a sheet prefix.')
  const col = (s: string) => [...s.toUpperCase()].reduce((sum, c) => sum * 26 + c.charCodeAt(0) - 64, 0) - 1
  const firstColumn = col(m[1]!)
  const firstRow = Number(m[2]) - 1
  const lastColumn = col(m[3] ?? m[1]!)
  const lastRow = Number(m[4] ?? m[2]) - 1
  if (lastColumn < firstColumn || lastRow < firstRow || lastColumn > MAX_COLUMN || lastRow > MAX_ROW) {
    throw new OfficeWorkerError('invalid-document', 'range exceeds Calc worksheet bounds or has reversed endpoints.')
  }
  return { firstColumn, firstRow, lastColumn, lastRow }
}

function decodeSpans(encoded: string, flags: boolean, maximum: number): Array<{ end: number; value: number }> {
  const tokens = encoded.trim().split(/\s+/)
  let prev = -1
  let flag = 0
  const out = tokens.map((tok, i) => {
    const f = tok.split(':')
    let value: number
    let end: number
    if (flags && i > 0) {
      value = flag = 1 - flag
      end = Number(f[0])
    } else {
      value = Number(f[0])
      end = Number(f[1])
      flag = value
    }
    prev = end
    return { end, value }
  })
  if (prev !== maximum) throw new OfficeWorkerError('invalid-document', 'Worksheet geometry incomplete.')
  return out
}

function calcDimension(data: DimensionData, first: number, last: number, maximum: number, scale: number): [number, number] {
  const sizes = decodeSpans(data.sizes, false, maximum)
  const hidden = decodeSpans(data.hidden, true, maximum)
  const filtered = decodeSpans(data.filtered, true, maximum)
  let pos = 0
  let start = 0
  let idx = 0
  let si = 0
  let hi = 0
  let fi = 0
  while (idx <= last) {
    const sz = sizes[si]!
    const hd = hidden[hi]!
    const fl = filtered[fi]!
    const end = Math.min(sz.end, hd.end, fl.end, last, idx < first ? first - 1 : last)
    const px = hd.value || fl.value || sz.value === 0 ? 0 : Math.max(1, Math.floor((sz.value * scale) / 15))
    if (idx === first) start = pos
    pos += (end - idx + 1) * px
    idx = end + 1
    if (idx > sz.end) si += 1
    if (idx > hd.end) hi += 1
    if (idx > fl.end) fi += 1
  }
  return [start / scale, (pos - start) / scale]
}

function sheetRangeRectangle(geometry: SheetGeometry, range: CellRange, scale: number): Rectangle {
  const [x, width] = calcDimension(geometry.columns, range.firstColumn, range.lastColumn, MAX_COLUMN, scale)
  const [y, height] = calcDimension(geometry.rows, range.firstRow, range.lastRow, MAX_ROW, scale)
  if (width <= 0 || height <= 0) {
    throw new OfficeWorkerError('invalid-document', 'Selected worksheet range is entirely hidden or filtered.')
  }
  return { x, y, width, height }
}

function splitRasterRectangle(
  rect: Rectangle,
  scale: number,
  limits: { maxPixels: number; maxDimension: number; maxTiles: number },
): Rectangle[] {
  const pixelW = Math.ceil(rect.width * scale - 1e-9)
  const pixelH = Math.ceil(rect.height * scale - 1e-9)
  let tileW = Math.min(pixelW, limits.maxDimension)
  let tileH = Math.min(pixelH, limits.maxDimension)
  if (tileW * tileH > limits.maxPixels) {
    const side = Math.floor(Math.sqrt(limits.maxPixels))
    if (tileW <= side) tileH = Math.floor(limits.maxPixels / tileW)
    else if (tileH <= side) tileW = Math.floor(limits.maxPixels / tileH)
    else {
      tileW = side
      tileH = Math.min(tileH, Math.floor(limits.maxPixels / tileW))
    }
  }
  const cols = Math.ceil(pixelW / tileW)
  const rows = Math.ceil(pixelH / tileH)
  if (cols * rows > limits.maxTiles) {
    throw new OfficeWorkerError('output-too-large', 'Raster batch exceeds maxPages after worksheet splitting.')
  }
  const out: Rectangle[] = []
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const left = (c * tileW) / scale
      const top = (r * tileH) / scale
      out.push({
        x: rect.x + left,
        y: rect.y + top,
        width: Math.min(tileW / scale, rect.width - left),
        height: Math.min(tileH / scale, rect.height - top),
      })
    }
  }
  return out
}

function unpremultiplyRgba(src: Uint8Array, tileMode: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(src.length)
  for (let i = 0; i < src.length; i += 4) {
    const a = src[i + 3]!
    const m = a === 0 ? 0 : 255 / a
    out[i] = src[i + (tileMode === 1 ? 2 : 0)]! * m
    out[i + 1] = src[i + 1]! * m
    out[i + 2] = src[i + (tileMode === 1 ? 0 : 2)]! * m
    out[i + 3] = a
  }
  return out
}

function engineString(mod: LokWasmModule, fn: string, types: string[], args: unknown[], office: number): string {
  const ptr = mod.ccall(fn, 'number', types, args)
  if (!ptr) throw engineError(mod, office)
  try {
    return mod.UTF8ToString(ptr)
  } finally {
    mod.ccall('free', null, ['number'], [ptr])
  }
}

async function runWasmRenderImages(
  assets: LoadedWasmAssets,
  req: Extract<OfficeJobRequest, { op: 'renderImages' }>,
): Promise<Extract<OfficeJobResponse, { op: 'renderImages' }>> {
  const sourceSha256 = await sha256Hex(req.bytes)
  return await withLokSession(assets, req.bytes, req.extension, req.timeoutMs, async (session) => {
    const { module: mod, document: doc, office, pdf } = session
    const call = (name: string, args: number[]) => mod.ccall(name, 'number', args.map(() => 'number'), args)
    const scale = req.dpi / 96

    interface Region {
      page: EnginePage
      rectangle: Rectangle
      number?: number
      sheet?: string
      range?: string
      rtl?: boolean
    }

    const selectPages = (pages: EnginePage[]) => {
      if (pages.length < 1) throw new OfficeWorkerError('invalid-document', 'The document contains no renderable pages.')
      const nums = req.pages === undefined || req.pages === 'all'
        ? Array.from({ length: pages.length }, (_, i) => i + 1)
        : [...req.pages]
      if (nums.length > req.maxPages) {
        throw new OfficeWorkerError('output-too-large', 'Selected page count exceeds maxPages.')
      }
      if (nums.some(n => n < 1 || n > pages.length)) {
        throw new OfficeWorkerError('invalid-document', `Selected page lies outside the ${String(pages.length)}-page document.`)
      }
      return {
        count: pages.length,
        regions: nums.map((number): Region => {
          const p = pages[number - 1]!
          return { page: p, number, rectangle: { x: 0, y: 0, width: p.width, height: p.height } }
        }),
      }
    }

    let pageCount = 0
    let sourceRegions: Region[] = []

    if (pdf) {
      const count = call('dsh_pdf_page_count', [doc])
      if (count < 1) throw engineError(mod, 0)
      const ptr = call('malloc', [8])
      if (!ptr) throw engineError(mod, 0)
      let pages: EnginePage[]
      try {
        pages = Array.from({ length: count }, (_, part) => {
          if (!call('dsh_pdf_page_size', [doc, part, ptr, ptr + 4])) throw engineError(mod, 0)
          const w = mod.HEAPU32[ptr / 4]!
          const h = mod.HEAPU32[ptr / 4 + 1]!
          return { part, x: 0, y: 0, width: w / 15, height: h / 15 }
        })
      } finally {
        call('free', [ptr])
      }
      const sel = selectPages(pages)
      pageCount = sel.count
      sourceRegions = sel.regions
    } else {
      if (!call('dsh_lok_document_initialize_rendering', [doc]) || !call('dsh_lok_document_listen', [doc])) {
        throw engineError(mod, office)
      }
      await session.idle()
      const docType = call('dsh_lok_document_type', [doc])
      if (docType === 0) {
        const rectsRaw = engineString(mod, 'dsh_lok_document_page_rectangles', ['number'], [doc], office)
        const pages = rectsRaw
          .split(';')
          .filter(s => s.trim())
          .flatMap<EnginePage>((s) => {
            const [x, y, w, h] = s.split(',').map(v => Number(v.trim()))
            if (w === undefined || h === undefined || w === 0 || h === 0) return []
            return [{ x: x ?? 0, y: y ?? 0, width: w / TWIPS_PER_CSS_PIXEL, height: h / TWIPS_PER_CSS_PIXEL, part: -1 }]
          })
        const sel = selectPages(pages)
        pageCount = sel.count
        sourceRegions = sel.regions
      } else if (docType === 2) {
        const parts = call('dsh_lok_document_parts', [doc])
        const sizes = JSON.parse(
          engineString(mod, 'dsh_lok_document_command_values', ['number', 'string'], [doc, '.uno:AllPageSize'], office),
        ) as { parts: Array<{ width: number; height: number }> }
        const pages = sizes.parts.slice(0, parts).map(({ width, height }, part) => ({
          part,
          x: 0,
          y: 0,
          width: width / 15,
          height: height / 15,
        }))
        const sel = selectPages(pages)
        pageCount = sel.count
        sourceRegions = sel.regions
      } else {
        const parts = call('dsh_lok_document_parts', [doc])
        const sheets = Array.from({ length: parts }, (_, part) => ({
          part,
          info: JSON.parse(engineString(mod, 'dsh_lok_document_part_info', ['number', 'number'], [doc, part], office)) as SheetPartInfo,
        }))
        pageCount = sheets.filter(s => s.info.visible).length
        const picked = req.sheet === undefined
          ? sheets.filter(s => s.info.visible)
          : sheets.filter(s => s.info.name === req.sheet)
        if (picked.length === 0) {
          throw new OfficeWorkerError('invalid-document', 'The exact worksheet name does not exist or workbook has no visible sheets.')
        }
        if (picked.length > req.maxPages) {
          throw new OfficeWorkerError('output-too-large', 'Selected worksheet count exceeds maxPages.')
        }
        for (const { part, info } of picked) {
          if (!call('dsh_lok_document_part', [doc, part])) throw engineError(mod, office)
          await session.idle()
          const range: CellRange = req.range === undefined
            ? { firstColumn: 0, firstRow: 0, lastColumn: info.lastcolumn, lastRow: info.lastrow }
            : parseCellRange(req.range)
          const geom = JSON.parse(
            engineString(mod, 'dsh_lok_document_command_values', ['number', 'string'], [doc, '.uno:SheetGeometryData'], office),
          ) as SheetGeometry
          const rectangle = sheetRangeRectangle(geom, range, scale)
          const page: EnginePage = { x: 0, y: 0, width: rectangle.x + rectangle.width, height: rectangle.y + rectangle.height, part }
          sourceRegions.push({ page, rectangle, sheet: info.name, range: formatRangeName(range), rtl: Boolean(info.rtllayout) })
        }
      }
    }

    const expanded: Region[] = []
    for (const r of sourceRegions) {
      if (r.sheet === undefined) {
        expanded.push(r)
      } else {
        const tiles = splitRasterRectangle(r.rectangle, scale, {
          maxPixels: req.maxPixels,
          maxDimension: req.maxDimension,
          maxTiles: req.maxPages - expanded.length,
        })
        for (const rectangle of tiles) expanded.push({ ...r, rectangle })
      }
    }

    const images: Array<{ meta: RenderedImageMeta; png: Uint8Array }> = []
    let totalBytes = 0

    for (const r of expanded) {
      const width = Math.ceil(r.rectangle.width * scale - 1e-9)
      const height = Math.ceil(r.rectangle.height * scale - 1e-9)
      if (width > req.maxDimension || height > req.maxDimension || width * height > Math.min(req.maxPixels, MAX_TILE_PIXELS)) {
        throw new OfficeWorkerError('output-too-large', 'Selected page exceeds maxPixels or maxDimension.')
      }
      if (r.sheet !== undefined) {
        const { x, y, width: rw, height: rh } = r.rectangle
        if (!call('dsh_lok_document_part', [doc, r.page.part])) throw engineError(mod, office)
        const cmd = `.uno:ViewRowColumnHeaders?x=${String(Math.round(x * 15))}&y=${String(Math.round(y * 15))}&width=${String(Math.round(rw * 15))}&height=${String(Math.round(rh * 15))}`
        if (
          !call('dsh_lok_document_viewport', [
            doc,
            Math.round(scale * 1440),
            21600,
            Math.round(x * 15),
            Math.round(y * 15),
            Math.round(rw * 15),
            Math.round(rh * 15),
          ])
        ) {
          throw engineError(mod, office)
        }
        engineString(mod, 'dsh_lok_document_command_values', ['number', 'string'], [doc, cmd], office)
        await session.idle()
      }

      const bufSize = width * height * 4
      const ptr = call('malloc', [bufSize])
      if (!ptr) throw engineError(mod, office)
      let rgba: Uint8ClampedArray
      try {
        new Uint8Array(mod.HEAPU32.buffer, ptr, bufSize).fill(0)
        const pos = [
          r.page.x + Math.round(r.rectangle.x * TWIPS_PER_CSS_PIXEL),
          r.page.y + Math.round(r.rectangle.y * TWIPS_PER_CSS_PIXEL),
          Math.max(1, Math.round(r.rectangle.width * TWIPS_PER_CSS_PIXEL)),
          Math.max(1, Math.round(r.rectangle.height * TWIPS_PER_CSS_PIXEL)),
        ]
        if (!call(pdf ? 'dsh_pdf_paint' : 'dsh_lok_document_paint', [doc, ptr, r.page.part, width, height, ...pos])) {
          throw engineError(mod, office)
        }
        const rawView = new Uint8Array(mod.HEAPU32.buffer, ptr, bufSize)
        rgba = pdf ? new Uint8ClampedArray(rawView) : unpremultiplyRgba(rawView, call('dsh_lok_document_tile_mode', [doc]))
      } finally {
        call('free', [ptr])
      }

      const png = encodePng(width, height, rgba)
      totalBytes += png.byteLength
      if (totalBytes > req.maxOutputBytes) {
        throw new OfficeWorkerError('output-too-large', 'PNG batch exceeds maxOutputBytes.')
      }
      const index = images.length + 1
      const fileName = `page-${String(index).padStart(4, '0')}.png`
      images.push({
        meta: {
          index,
          ...(r.number === undefined ? {} : { page: r.number }),
          ...(r.sheet === undefined ? {} : { sheet: r.sheet, range: r.range!, rtl: r.rtl! }),
          fileName,
          width,
          height,
          rectangle: r.rectangle,
          byteLength: png.byteLength,
        },
        png,
      })
    }

    return {
      op: 'renderImages',
      backend: 'wasm',
      rasterEngine: pdf ? 'pdfium' : 'libreoffice',
      sourceSha256,
      dpi: req.dpi,
      pageCount,
      images,
      missingFonts: [],
    }
  })
}

type ReamTarget = 'pdf' | 'html' | 'md' | 'svg' | 'docx' | 'xlsx'

const REAM_TARGETS: Readonly<Record<string, ReamTarget>> = {
  pdf: 'pdf',
  html: 'html',
  htm: 'html',
  md: 'md',
  markdown: 'md',
  svg: 'svg',
  docx: 'docx',
  xlsx: 'xlsx',
}

async function convertWithReamkit(bytes: Uint8Array, format: string, maxOutputBytes: number): Promise<Uint8Array> {
  const target = REAM_TARGETS[format.toLowerCase()]
  if (target === undefined) {
    throw new OfficeWorkerError('unsupported-format', `Unsupported output format '${format}' in reamkit fallback mode.`)
  }
  const { Ream } = await import('reamkit')
  let converted: Uint8Array | string
  try {
    const doc = Ream.parse(bytes)
    converted = await doc.convert(target) as Uint8Array | string
  } catch (cause) {
    const msg = cause instanceof Error ? cause.message : String(cause)
    const code: OfficeErrorCode = /unrecognized|unsupported/i.test(msg) ? 'unsupported-format' : 'invalid-document'
    throw new OfficeWorkerError(code, msg, { cause })
  }
  const out = typeof converted === 'string' ? new TextEncoder().encode(converted) : new Uint8Array(converted)
  if (out.byteLength > maxOutputBytes) {
    throw new OfficeWorkerError('output-too-large', 'Converted output exceeds maxOutputBytes.')
  }
  validateOutputBytes(out, target)
  return out
}

export async function runOfficeJob(
  req: OfficeJobRequest,
  onProgress?: ProgressCallback,
): Promise<OfficeJobResponse> {
  if (req.op === 'discover') {
    const version = await probeWasmSource(req.source)
    if (version !== null) {
      return {
        op: 'discover',
        backend: 'wasm',
        version,
        wasmAvailable: true,
      }
    }
    return {
      op: 'discover',
      backend: 'reamkit',
      version: '1.36.1',
      wasmAvailable: false,
    }
  }

  const maxOutputBytes = req.maxOutputBytes ?? 128 * 1024 * 1024
  const timeoutMs = req.timeoutMs ?? 120_000
  const assets = await loadWasmAssets(req.source, onProgress)

  if (req.op === 'renderImages') {
    if (assets === null) {
      throw new OfficeWorkerError(
        'unavailable',
        'Direct Office rasterization requires the LibreOffice WASM engine.',
      )
    }
    return await runWasmRenderImages(assets, req)
  }

  if (assets !== null) {
    const maxImageResolution = req.maxImageResolution ?? 144
    const output = await withLokSession(assets, req.bytes, req.extension, timeoutMs, (session) => {
      const { module: mod, office, document: doc } = session
      const outPath = `/dsh/output.${req.format}`
      const filterOptions = req.format === 'pdf'
        ? JSON.stringify({
          ExportBookmarks: { type: 'boolean', value: 'true' },
          ReduceImageResolution: { type: 'boolean', value: 'true' },
          MaxImageResolution: { type: 'long', value: String(maxImageResolution) },
        })
        : req.format === 'txt'
          ? 'UTF8,LF'
          : ''
      const ok = mod.ccall(
        'dsh_lok_document_export',
        'number',
        ['number', 'number', 'string', 'string', 'string', 'number', 'string'],
        [office, doc, `file://${outPath}`, req.format, filterOptions, Number(req.recalculate), req.sheet ?? ''],
      )
      if (!ok) throw engineError(mod, office)
      if (!mod.FS.analyzePath(outPath).exists) {
        throw new OfficeWorkerError('invalid-output', 'LibreOffice WASM did not create its output file.')
      }
      const st = mod.FS.stat(outPath)
      if (!mod.FS.isFile(st.mode)) {
        throw new OfficeWorkerError('invalid-output', 'Generated output is not a regular file.')
      }
      if (st.size > maxOutputBytes) {
        throw new OfficeWorkerError('output-too-large', 'Generated output exceeds maxOutputBytes.')
      }
      const data = mod.FS.readFile(outPath).slice()
      validateOutputBytes(data, req.format)
      return data
    })
    return {
      op: 'convert',
      backend: 'wasm',
      output,
      missingFonts: [],
    }
  }

  if (req.recalculate) {
    throw new OfficeWorkerError(
      'unavailable',
      'Spreadsheet formula recalculation requires the LibreOffice WASM engine.',
    )
  }
  const output = await convertWithReamkit(req.bytes, req.format, maxOutputBytes)
  return {
    op: 'convert',
    backend: 'reamkit',
    output,
    missingFonts: [],
  }
}
