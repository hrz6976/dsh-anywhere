/**
 * Pure Emscripten `@ffmpeg/core` (single-threaded, zero `SharedArrayBuffer`) runner.
 *
 * Compiles `ffmpeg-core.wasm` once per ephemeral Worker lifetime and instantiates a fresh
 * `MEMFS` + WASM instance per invocation (~2 ms warm start) so C globals, `abort()` stack
 * unwinds, and `MEMFS` files never leak across calls.
 */
import {
  DownloadProgressTracker,
  readResponseBytes,
  type ProgressCallback,
} from '../../vm/fetch-progress.ts'
import { readTarGzArchive } from '../../vm/tar-gz.ts'

export interface StagedFile {
  readonly path: string
  readonly data: Uint8Array
}

export interface FfmpegRunRequest {
  readonly tool: 'ffmpeg' | 'ffprobe'
  readonly args: readonly string[]
  readonly cwd: string
  readonly stdin: Uint8Array
  readonly dirs: readonly string[]
  readonly files: readonly StagedFile[]
  readonly coreJsUrl: string
  readonly wasmUrl: string
  readonly fontArchiveUrl?: string
}

export interface FfmpegRunResponse {
  readonly exitCode: number
  readonly stdout: Uint8Array
  readonly stderr: Uint8Array
  readonly outputs: StagedFile[]
}

interface EmscriptenFs {
  init(
    input: () => number | null,
    output: (byte: number | null) => void,
    error: (byte: number | null) => void,
  ): void
  mkdirTree(path: string): void
  chdir(path: string): void
  writeFile(path: string, data: Uint8Array, opts: { canOwn: boolean }): void
  readFile(path: string): Uint8Array
  readdir(path: string): string[]
  lstat(path: string): { mode: number; mtime: Date }
  utime(path: string, atime: number, mtime: number): void
  isFile(mode: number): boolean
  isDir(mode: number): boolean
  isLink(mode: number): boolean
}

interface FfmpegCoreModule {
  readonly FS: EmscriptenFs
  ret: number
  reset(): void
  stringsToPtr(strs: readonly string[]): number
  _ffmpeg(argc: number, argvPtr: number): number | undefined
  _ffprobe(argc: number, argvPtr: number): number | undefined
}

type FfmpegCoreFactory = (overrides: Record<string, unknown>) => Promise<FfmpegCoreModule>

const STAGED_SENTINEL_TS = 1
const encoder = new TextEncoder()

class ByteCollector {
  private buf = new Uint8Array(4096)
  private len = 0

  push(byte: number | null): void {
    if (byte === null) return
    if (this.len >= this.buf.byteLength) {
      const next = new Uint8Array(this.buf.byteLength * 2)
      next.set(this.buf)
      this.buf = next
    }
    this.buf[this.len++] = byte & 0xff
  }

  pushBytes(bytes: Uint8Array): void {
    for (let i = 0; i < bytes.byteLength; i += 1) {
      this.push(bytes[i]!)
    }
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.len)
  }
}

function parentDir(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx <= 0 ? '/' : path.slice(0, idx)
}

function collectModifiedFiles(
  fs: EmscriptenFs,
  dir: string,
  staged: ReadonlySet<string>,
  outputs: StagedFile[],
): void {
  let entries: string[]
  try {
    entries = fs.readdir(dir)
  } catch {
    return
  }
  for (const name of entries) {
    if (name === '.' || name === '..') continue
    if (dir === '/' && (name === 'dev' || name === 'proc')) continue
    const full = dir === '/' ? `/${name}` : `${dir}/${name}`
    let st: ReturnType<EmscriptenFs['lstat']>
    try {
      st = fs.lstat(full)
    } catch {
      continue
    }
    if (fs.isLink(st.mode)) continue
    if (fs.isDir(st.mode)) {
      collectModifiedFiles(fs, full, staged, outputs)
    } else if (fs.isFile(st.mode)) {
      if (staged.has(full) && st.mtime.getTime() === STAGED_SENTINEL_TS) continue
      outputs.push({ path: full, data: fs.readFile(full) })
    }
  }
}

let cachedFactoryUrl: string | null = null
let cachedFactory: Promise<FfmpegCoreFactory> | null = null
let cachedWasmUrl: string | null = null
let cachedWasmModule: Promise<WebAssembly.Module> | null = null
let cachedFontsUrl: string | null = null
let cachedFonts: Promise<StagedFile[]> | null = null

async function loadFonts(fontArchiveUrl: string, onProgress?: ProgressCallback): Promise<StagedFile[]> {
  if (cachedFonts !== null && cachedFontsUrl === fontArchiveUrl) return await cachedFonts
  cachedFontsUrl = fontArchiveUrl
  cachedFonts = (async () => {
    const tracker = new DownloadProgressTracker('[ffmpeg]', 'Fonts', onProgress, { expectedResponses: 1 })
    tracker.start()
    const entries = await readTarGzArchive(fontArchiveUrl, tracker)
    if (entries === null) throw new Error(`Failed to fetch fonts archive from ${fontArchiveUrl}`)
    const out: StagedFile[] = []
    for (const [entryPath, data] of entries) {
      if (!/\.(?:ttf|otf|ttc)$/i.test(entryPath)) continue
      const base = entryPath.slice(entryPath.lastIndexOf('/') + 1)
      if (!base) continue
      out.push({ path: `/dsh-fonts/${base}`, data })
    }
    return out
  })()
  cachedFonts.catch(() => {
    if (cachedFontsUrl === fontArchiveUrl) {
      cachedFonts = null
      cachedFontsUrl = null
    }
  })
  return await cachedFonts
}

async function loadFactory(coreJsUrl: string): Promise<FfmpegCoreFactory> {
  if (cachedFactory !== null && cachedFactoryUrl === coreJsUrl) return await cachedFactory
  cachedFactoryUrl = coreJsUrl
  cachedFactory = (async () => {
    const g = globalThis as { self?: unknown; createFFmpegCore?: FfmpegCoreFactory }
    if (g.self === undefined) {
      g.self = Object.assign(globalThis, { location: { href: coreJsUrl } })
    }
    const mod = await import(/* @vite-ignore */ coreJsUrl) as { default?: FfmpegCoreFactory }
    const fn = mod.default ?? g.createFFmpegCore
    if (typeof fn !== 'function') {
      throw new Error(`ffmpeg-core loader at ${coreJsUrl} did not export createFFmpegCore`)
    }
    return fn
  })()
  cachedFactory.catch(() => {
    if (cachedFactoryUrl === coreJsUrl) {
      cachedFactory = null
      cachedFactoryUrl = null
    }
  })
  return await cachedFactory
}

async function loadWasmModule(wasmUrl: string, onProgress?: ProgressCallback): Promise<WebAssembly.Module> {
  if (cachedWasmModule !== null && cachedWasmUrl === wasmUrl) return await cachedWasmModule
  cachedWasmUrl = wasmUrl
  cachedWasmModule = (async () => {
    if (wasmUrl.startsWith('file://')) {
      const { readFile } = await import('node:fs/promises')
      const { fileURLToPath } = await import('node:url')
      const bytes = await readFile(fileURLToPath(wasmUrl))
      return await WebAssembly.compile(bytes)
    }
    const tracker = new DownloadProgressTracker('[ffmpeg]', 'FFmpeg runtime', onProgress, { expectedResponses: 1 })
    tracker.start()
    const res = await fetch(wasmUrl)
    if (!res.ok) throw new Error(`Failed to fetch ffmpeg-core.wasm (${String(res.status)}) from ${wasmUrl}`)
    const bytes = await readResponseBytes(res, tracker)
    tracker.initializing()
    return await WebAssembly.compile(bytes as Uint8Array<ArrayBuffer>)
  })()
  cachedWasmModule.catch(() => {
    if (cachedWasmUrl === wasmUrl) {
      cachedWasmModule = null
      cachedWasmUrl = null
    }
  })
  return await cachedWasmModule
}

export async function runFfmpegInMemory(
  req: FfmpegRunRequest,
  onProgress?: ProgressCallback,
): Promise<FfmpegRunResponse> {
  const [createCore, wasmModule, fonts] = await Promise.all([
    loadFactory(req.coreJsUrl),
    loadWasmModule(req.wasmUrl, onProgress),
    req.fontArchiveUrl ? loadFonts(req.fontArchiveUrl, onProgress) : Promise.resolve<StagedFile[]>([]),
  ])

  let stdinOffset = 0
  const stdout = new ByteCollector()
  const stderr = new ByteCollector()
  const staged = new Set<string>()

  const core = await createCore({
    instantiateWasm(imports: WebAssembly.Imports, receiveInstance: (instance: WebAssembly.Instance) => void) {
      WebAssembly.instantiate(wasmModule, imports).then(
        instance => { receiveInstance(instance) },
        err => { throw err },
      )
      return {}
    },
    preRun: [
      (mod: FfmpegCoreModule) => {
        mod.FS.init(
          () => (stdinOffset < req.stdin.byteLength ? req.stdin[stdinOffset++]! : null),
          byte => { stdout.push(byte) },
          byte => { stderr.push(byte) },
        )
      },
    ],
  })

  core.FS.mkdirTree(req.cwd || '/')
  for (const dir of req.dirs) {
    if (dir && dir !== '/') core.FS.mkdirTree(dir)
  }
  for (const file of [...req.files, ...fonts]) {
    core.FS.mkdirTree(parentDir(file.path))
    core.FS.writeFile(file.path, file.data, { canOwn: true })
    // MEMFS updates the timestamp on truncate or write, even for same-size overwrites.
    core.FS.utime(file.path, STAGED_SENTINEL_TS, STAGED_SENTINEL_TS)
    staged.add(file.path)
  }
  core.FS.chdir(req.cwd || '/')

  const prog = req.tool === 'ffprobe' ? './ffprobe' : './ffmpeg'
  const fullArgs = [prog, ...req.args]

  core.reset()
  let retVal: number | undefined
  let trappedCode: number | null = null
  try {
    const fn = req.tool === 'ffprobe' ? core._ffprobe : core._ffmpeg
    retVal = fn.call(core, fullArgs.length, core.stringsToPtr(fullArgs))
  } catch (err) {
    // `@ffmpeg/core`'s `exit_program(code)` records `Module.ret = code` and unwinds via `abort()`.
    if (err instanceof WebAssembly.RuntimeError && !err.message.startsWith('Aborted()')) {
      stderr.pushBytes(encoder.encode(`\n[ffmpeg-wasm] WebAssembly trap: ${err.message}\n`))
      trappedCode = 139
    } else if (!(err instanceof Error) || !err.message.startsWith('Aborted')) {
      throw err
    }
  }

  const exitCode = trappedCode !== null
    ? trappedCode
    : typeof retVal === 'number'
      ? retVal
      : core.ret >= 0
        ? core.ret
        : 1

  const outputs: StagedFile[] = []
  if (trappedCode === null) {
    collectModifiedFiles(core.FS, '/', staged, outputs)
  }

  return {
    exitCode: exitCode & 0xff,
    stdout: stdout.toUint8Array(),
    stderr: stderr.toUint8Array(),
    outputs,
  }
}
