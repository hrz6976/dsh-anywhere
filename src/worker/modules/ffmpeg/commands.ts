/**
 * Guest `ffmpeg` & `ffprobe` `HostCommand` handlers (`kwcmd` over vsock port 1020).
 */
import type { CommandsOption, HostCommandContext } from 'unkernel/web'
import type { EphemeralRunOptions } from '../../vm/ephemeral-worker.ts'
import {
  assertSharedPath, assertWritableGuestPath, OutsideSharedPathError, reportOutsideSharedPath, statIfExists, writeSharedFile, type SharedFileIO,
  createStderrProgressWriter,
  parentGuestDir,
  readStdinBytes,
  resolveGuestPath,
  writeStreamBytes,
} from '../../vm/guest-paths.ts'
import type { FfmpegRunRequest, FfmpegRunResponse, StagedFile } from './runner.ts'

export interface FfmpegCommandsOptions {
  readonly fs: SharedFileIO
  readonly dropCaches: () => Promise<void>
  readonly getWasmUrls: () => Promise<{
    readonly coreJsUrl: string
    readonly wasmUrl: string
    readonly fontArchiveUrl?: string
  }> | {
    readonly coreJsUrl: string
    readonly wasmUrl: string
    readonly fontArchiveUrl?: string
  }
  readonly runWorker: (req: FfmpegRunRequest, opts?: EphemeralRunOptions) => Promise<FfmpegRunResponse>
  readonly workerEntryUrl?: string
}

function isStdinToken(tok: string): boolean {
  return tok === '-' || tok === 'pipe:' || tok === 'pipe:0' || tok === 'fd:0'
}

function argsReadStdin(tool: 'ffmpeg' | 'ffprobe', args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!
    if (tok === '-i' && i + 1 < args.length && isStdinToken(args[i + 1]!)) return true
    if (tool === 'ffprobe' && isStdinToken(tok)) return true
  }
  return false
}

function candidatePathFromArg(tok: string): string | null {
  if (!tok || tok === '-' || tok.startsWith('-')) return null
  if (/^(?:pipe|fd|http|https|rtmp|rtsp|tcp|udp|lavfi|anullsrc|sine|testsrc|color):/i.test(tok)) return null
  if (tok.startsWith('file:')) return tok.slice(5) || null
  return tok
}

const CJK_RE = /[\u2e80-\u9fff\u3000-\u30ff\uf900-\ufaff]/
const FILTER_FLAGS = new Set(['-vf', '-filter:v', '-filter_complex', '-lavfi'])

/** Split an FFmpeg filtergraph string on `sep`, respecting `'...'` quotes and `\` escapes. */
function splitFilter(input: string, sep: string): string[] {
  const parts: string[] = []
  let start = 0
  let inQuote = false
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!
    if (ch === '\\' && !inQuote) { i += 1; continue }
    if (ch === "'") { inQuote = !inQuote; continue }
    if (!inQuote && ch === sep) {
      parts.push(input.slice(start, i))
      start = i + 1
    }
  }
  parts.push(input.slice(start))
  return parts
}

function unescapeFilterValue(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1)
  }
  return trimmed.replace(/\\(.)/g, '$1')
}

async function processFilterGraph(
  graph: string,
  fs: SharedFileIO,
  cwd: string,
  fileMap: Map<string, Uint8Array>,
  neededFonts: Set<string>,
): Promise<string> {
  const stageFile = async (rawPath: string): Promise<Uint8Array | undefined> => {
    const abs = resolveGuestPath(cwd, unescapeFilterValue(rawPath))
    assertSharedPath(abs)
    const existing = fileMap.get(abs)
    if (existing !== undefined) return existing
    const st = await statIfExists(fs, abs)
    if (!st?.isFile()) return undefined
    const bytes = await fs.readFile(abs) as Uint8Array
    fileMap.set(abs, bytes)
    return bytes
  }

  const chains = splitFilter(graph, ';')
  for (let ci = 0; ci < chains.length; ci += 1) {
    const filters = splitFilter(chains[ci]!, ',')
    for (let fi = 0; fi < filters.length; fi += 1) {
      const seg = filters[fi]!
      // Preserve optional leading `[in]` pad labels and trailing `[out]` pad labels.
      const match = /^((?:\s*\[[^\]]*\])*)\s*([a-zA-Z0-9_]+)(?:=(.*?))?((?:\s*\[[^\]]*\])*)\s*$/.exec(seg)
      if (!match) continue
      const [, leading = '', name, rawOpts, trailing = ''] = match
      if (name !== 'subtitles' && name !== 'ass' && name !== 'drawtext') continue

      const opts = rawOpts !== undefined && rawOpts.length > 0 ? splitFilter(rawOpts, ':') : []
      let hasFontsDir = false
      let hasForceStyle = false
      let hasFontFile = false
      let textSample = ''

      for (let oi = 0; oi < opts.length; oi += 1) {
        const opt = opts[oi]!
        const eq = opt.indexOf('=')
        if (eq === -1) {
          if (oi === 0 && (name === 'subtitles' || name === 'ass')) {
            const bytes = await stageFile(opt)
            if (bytes) textSample += new TextDecoder().decode(bytes)
          }
          continue
        }
        const key = opt.slice(0, eq).trim()
        const val = opt.slice(eq + 1)
        if ((name === 'subtitles' || name === 'ass') && (key === 'filename' || key === 'f')) {
          const bytes = await stageFile(val)
          if (bytes) textSample += new TextDecoder().decode(bytes)
        } else if ((name === 'subtitles' || name === 'ass') && key === 'fontsdir') {
          hasFontsDir = true
        } else if ((name === 'subtitles' || name === 'ass') && key === 'force_style') {
          hasForceStyle = true
          textSample += unescapeFilterValue(val)
        } else if (name === 'drawtext' && key === 'fontfile') {
          hasFontFile = true
          await stageFile(val)
        } else if (name === 'drawtext' && key === 'textfile') {
          const bytes = await stageFile(val)
          if (bytes) textSample += new TextDecoder().decode(bytes)
        } else if (name === 'drawtext' && key === 'text') {
          textSample += unescapeFilterValue(val)
        }
      }

      const extra: string[] = []
      if ((name === 'subtitles' || name === 'ass') && !hasFontsDir) {
        const cjk = CJK_RE.test(textSample)
        const family = cjk ? 'NotoSansSC' : 'LiberationSans'
        neededFonts.add(family)
        // ASS styles and inline overrides can request multiple families.
        for (const match of textSample.matchAll(/(?:^Style:\s*[^,]*,|FontName=|\\fn)([^,}\\\r\n]+)/gim)) {
          neededFonts.add(match[1].replace(/\s/g, ''))
        }
        extra.push('fontsdir=/dsh-fonts')
        if (name === 'subtitles' && !hasForceStyle) {
          const fontName = cjk ? 'Noto Sans SC' : 'Liberation Sans'
          extra.push(`force_style='FontName=${fontName}'`)
        }
      } else if (name === 'drawtext' && !hasFontFile) {
        const fontFile = CJK_RE.test(textSample) ? 'NotoSansSC-Regular.otf' : 'LiberationSans-Regular.ttf'
        neededFonts.add(fontFile)
        extra.push(`fontfile=/dsh-fonts/${fontFile}`)
      }

      if (extra.length > 0) {
        const allOpts = [...opts, ...extra].join(':')
        filters[fi] = `${leading}${name}=${allOpts}${trailing}`
      }
    }
    chains[ci] = filters.join(',')
  }
  return chains.join(';')
}

async function stageInputs(
  fs: SharedFileIO,
  cwd: string,
  tool: 'ffmpeg' | 'ffprobe',
  args: readonly string[],
): Promise<{ dirs: string[]; files: StagedFile[]; args: string[]; neededFonts: string[] }> {
  const dirSet = new Set<string>([resolveGuestPath('/', cwd || '/')])
  const fileMap = new Map<string, Uint8Array>()
  const rewrittenArgs = [...args]
  const neededFonts = new Set<string>()

  const placeholders = new Set<string>()
  let format = ''
  for (const [i, tok] of args.entries()) {
    const prev = args[i - 1]
    if (tool === 'ffmpeg' && prev !== undefined && FILTER_FLAGS.has(prev)) {
      rewrittenArgs[i] = await processFilterGraph(tok, fs, cwd, fileMap, neededFonts)
      continue
    }
    if (prev === '-f') format = tok
    const raw = candidatePathFromArg(tok)
    if (raw === null) continue
    const abs = resolveGuestPath(cwd, raw)
    const isInput = prev === '-i' || /^-(?:filter_script(?::.*)?|filter_complex_script|attach)$/.test(prev ?? '')
    const probeInput = tool === 'ffprobe' && prev !== '-o' && (/[/.]/.test(raw) || prev === undefined)
    const outputArg = i === args.length - 1 && (tool === 'ffmpeg' || prev === '-o') && !isInput
    if (isInput && format === 'lavfi') { format = ''; continue }
    if (isInput || outputArg || probeInput) assertSharedPath(abs)
    const stat = await statIfExists(fs, abs)
    if (stat?.isFile()) {
      if (isInput || (tool === 'ffprobe' && prev !== '-o')) {
        if (!fileMap.has(abs)) fileMap.set(abs, await fs.readFile(abs) as Uint8Array)
        if (prev === '-i' && format === 'concat') {
          const manifest = new TextDecoder().decode(fileMap.get(abs))
          for (const line of manifest.split(/\r?\n/)) {
            const match = /^\s*file\s+((?:'[^']*'|\\.|[^\s'\\])+)/.exec(line)
            if (!match) continue
            const name = match[1]!.replace(/'([^']*)'|\\(.)/g, (_, quoted, escaped) => quoted ?? escaped)
            const path = resolveGuestPath(parentGuestDir(abs), name)
            assertSharedPath(path)
            if (!fileMap.has(path)) fileMap.set(path, await fs.readFile(path) as Uint8Array)
          }
        }
      } else {
        // Preserve FFmpeg's overwrite checks without reading the previous output.
        placeholders.add(abs)
      }
    } else if (stat?.isDirectory()) {
      dirSet.add(abs)
    } else if ((await statIfExists(fs, parentGuestDir(abs)))?.isDirectory()) {
      dirSet.add(parentGuestDir(abs))
    }
    if (prev === '-i') format = ''
  }
  for (const path of placeholders) {
    if (!fileMap.has(path)) fileMap.set(path, new Uint8Array(0))
  }

  return {
    dirs: [...dirSet],
    files: [...fileMap.entries()].map(([path, data]) => ({ path, data })),
    args: rewrittenArgs,
    neededFonts: [...neededFonts],
  }
}

async function handleFfmpeg(
  tool: 'ffmpeg' | 'ffprobe',
  ctx: HostCommandContext,
  opts: FfmpegCommandsOptions,
): Promise<number> {
  const { fs } = opts
  const cwd = resolveGuestPath('/', ctx.cwd || '/')
  const needsStdin = !ctx.isTTY.stdin && argsReadStdin(tool, ctx.args)
  const [stdin, staged, urls] = await Promise.all([
    needsStdin ? readStdinBytes(ctx) : Promise.resolve(new Uint8Array(0)),
    stageInputs(fs, cwd, tool, ctx.args),
    opts.getWasmUrls(),
  ])

  const effectiveArgs = tool === 'ffmpeg'
    && !needsStdin
    && !staged.args.includes('-nostdin')
    && !staged.args.includes('-stdin')
    ? ['-nostdin', ...staged.args]
    : [...staged.args]

  const progress = createStderrProgressWriter(ctx.stderr)
  let res: FfmpegRunResponse
  try {
    res = await opts.runWorker(
      {
        tool,
        args: effectiveArgs,
        cwd,
        stdin,
        dirs: staged.dirs,
        files: staged.files,
        coreJsUrl: urls.coreJsUrl,
        wasmUrl: urls.wasmUrl,
        ...(staged.neededFonts.length && urls.fontArchiveUrl ? { fontArchiveUrl: urls.fontArchiveUrl, neededFonts: staged.neededFonts } : {}),
      },
      {
        transferInput: true,
        signal: ctx.signal,
        onProgress: progress.write,
        ...(opts.workerEntryUrl !== undefined ? { workerEntryUrl: opts.workerEntryUrl } : {}),
      },
    )
  } finally {
    await progress.flush()
  }

  for (const out of res.outputs) assertWritableGuestPath(out.path, ctx.env)
  for (const out of res.outputs) await writeSharedFile(fs, out.path, out.data, { mkdirp: true })
  await opts.dropCaches()

  await Promise.all([
    writeStreamBytes(ctx.stdout, res.stdout),
    writeStreamBytes(ctx.stderr, res.stderr),
  ])
  return res.exitCode
}

export function buildFfmpegCommands(opts: FfmpegCommandsOptions): CommandsOption {
  const run = async (tool: 'ffmpeg' | 'ffprobe', ctx: HostCommandContext): Promise<number> => {
    try { return await handleFfmpeg(tool, ctx, opts) }
    catch (error) {
      if (error instanceof OutsideSharedPathError) return await reportOutsideSharedPath(tool, ctx, error)
      throw error
    }
  }
  return { ffmpeg: ctx => run('ffmpeg', ctx), ffprobe: ctx => run('ffprobe', ctx) }
}
