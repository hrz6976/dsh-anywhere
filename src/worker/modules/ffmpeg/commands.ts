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
  readonly getWasmUrls: () => Promise<{ readonly coreJsUrl: string; readonly wasmUrl: string }> | { readonly coreJsUrl: string; readonly wasmUrl: string }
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

async function stageInputs(
  fs: SharedFileIO,
  cwd: string,
  tool: 'ffmpeg' | 'ffprobe',
  args: readonly string[],
): Promise<{ dirs: string[]; files: StagedFile[] }> {
  const dirSet = new Set<string>([resolveGuestPath('/', cwd || '/')])
  const fileMap = new Map<string, Uint8Array>()

  const placeholders = new Set<string>()
  let format = ''
  for (const [i, tok] of args.entries()) {
    const prev = args[i - 1]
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
    && !ctx.args.includes('-nostdin')
    && !ctx.args.includes('-stdin')
    ? ['-nostdin', ...ctx.args]
    : [...ctx.args]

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
