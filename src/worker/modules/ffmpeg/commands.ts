/**
 * Guest `ffmpeg` & `ffprobe` `HostCommand` handlers (`kwcmd` over vsock port 1020).
 */
import type { CommandsOption, HostCommandContext } from 'unkernel/web'
import type { EphemeralRunOptions } from '../../vm/ephemeral-worker.ts'
import type { GuestFsClient } from '../../vm/fs-client.ts'
import {
  assertWritableGuestPath,
  createStderrProgressWriter,
  parentGuestDir,
  readStdinBytes,
  resolveGuestPath,
  writeStreamBytes,
} from '../../vm/guest-paths.ts'
import type { FfmpegRunRequest, FfmpegRunResponse, StagedFile } from './runner.ts'

export interface FfmpegCommandsOptions {
  readonly getFsClient: () => Promise<GuestFsClient>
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
  fs: GuestFsClient,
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
    const stat = await fs.stat(abs).catch(() => null)
    if (stat?.type === 'file') {
      if (isInput || (tool === 'ffprobe' && prev !== '-o')) {
        if (!fileMap.has(abs)) fileMap.set(abs, (await fs.read(abs)).bytes)
        if (prev === '-i' && format === 'concat') {
          const manifest = new TextDecoder().decode(fileMap.get(abs))
          for (const line of manifest.split(/\r?\n/)) {
            const match = /^\s*file\s+((?:'[^']*'|\\.|[^\s'\\])+)/.exec(line)
            if (!match) continue
            const name = match[1]!.replace(/'([^']*)'|\\(.)/g, (_, quoted, escaped) => quoted ?? escaped)
            const path = resolveGuestPath(parentGuestDir(abs), name)
            if (!fileMap.has(path)) fileMap.set(path, (await fs.read(path)).bytes)
          }
        }
      } else {
        // Preserve FFmpeg's overwrite checks without reading the previous output.
        placeholders.add(abs)
      }
    } else if (stat?.type === 'directory') {
      dirSet.add(abs)
    } else if ((await fs.stat(parentGuestDir(abs)).catch(() => null))?.type === 'directory') {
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
  const [fs, urls] = await Promise.all([opts.getFsClient(), opts.getWasmUrls()])
  const cwd = resolveGuestPath('/', ctx.cwd || '/')
  const needsStdin = !ctx.isTTY.stdin && argsReadStdin(tool, ctx.args)
  const [stdin, staged] = await Promise.all([
    needsStdin ? readStdinBytes(ctx) : Promise.resolve(new Uint8Array(0)),
    stageInputs(fs, cwd, tool, ctx.args),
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

  for (const out of res.outputs) {
    assertWritableGuestPath(out.path, ctx.env)
    await fs.writeAtomic(out.path, out.data, { mkdirp: true })
  }

  await Promise.all([
    writeStreamBytes(ctx.stdout, res.stdout),
    writeStreamBytes(ctx.stderr, res.stderr),
  ])
  return res.exitCode
}

export function buildFfmpegCommands(opts: FfmpegCommandsOptions): CommandsOption {
  return {
    ffmpeg: ctx => handleFfmpeg('ffmpeg', ctx, opts),
    ffprobe: ctx => handleFfmpeg('ffprobe', ctx, opts),
  }
}
