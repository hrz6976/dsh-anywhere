/**
 * Guest `onnx-run` `HostCommand` handler (`kwcmd` over vsock port 1020).
 *
 * Exposes `onnxruntime-web` (WebGPU + Wasm SIMD) to both bash and the guest Python
 * `onnxruntime` shim via an ephemeral host sub-Worker.
 */
import type { CommandsOption, HostCommandContext } from 'unkernel/web'
import type { EphemeralRunOptions } from '../../vm/ephemeral-worker.ts'
import {
  assertSharedPath,
  assertWritableGuestPath,
  createStderrProgressWriter,
  OutsideSharedPathError,
  readStdinBytes,
  reportOutsideSharedPath,
  resolveGuestPath,
  statIfExists,
  writeSharedFile,
  writeStreamBytes,
  type SharedFileIO,
} from '../../vm/guest-paths.ts'
import type {
  OnnxModelRef,
  OnnxProviderChoice,
  OnnxRunRequest,
  OnnxRunResponse,
} from './runner.ts'

export interface OnnxCommandsOptions {
  readonly fs: SharedFileIO
  readonly dropCaches: () => Promise<void>
  readonly getWasmUrl: () => Promise<string> | string
  readonly runWorker: (req: OnnxRunRequest, opts?: EphemeralRunOptions) => Promise<OnnxRunResponse>
  readonly workerEntryUrl?: string
}

const encoder = new TextEncoder()

const USAGE = [
  'Usage:',
  '  onnx-run info [--json]',
  '  onnx-run inspect <model.onnx> [--provider auto|webgpu|wasm] [--json]',
  '  onnx-run run <model.onnx> --in <inputs.npz|inputs.json|-> [--out <outputs.npz|outputs.json|->] [--outputs name1,name2] [--provider auto|webgpu|wasm]',
  '',
  'Runs ONNX models on the host browser via onnxruntime-web (WebGPU with automatic Wasm SIMD fallback).',
  'Model and tensor paths must live under /workspaces or /root/.dsh.',
  'JSON tensors: {"<name>": {"type": "float32", "dims": [1, 3], "data": [1, 2, 3]}, ...} (int64 data may be strings).',
  'From Python, `import onnxruntime as ort` uses this command automatically.',
  '',
].join('\n')

function parseProvider(raw: string | undefined): OnnxProviderChoice {
  if (!raw || raw === 'auto') return 'auto'
  if (raw === 'webgpu' || raw === 'wasm') return raw
  throw new Error(`Invalid --provider "${raw}" (expected auto, webgpu, or wasm)`)
}

function inferFormat(path: string, fallback: 'npz' | 'json'): 'npz' | 'json' {
  const lower = path.toLowerCase()
  if (lower.endsWith('.npz')) return 'npz'
  if (lower.endsWith('.json')) return 'json'
  return fallback
}

/**
 * Identifies the model (and optional `<model>.onnx.data` external weights) by path, inode, size and
 * mtime. Shared-file writes rename a temp file into place, so any rewrite changes the key.
 */
async function modelRef(fs: SharedFileIO, absModelPath: string, withBytes: boolean): Promise<OnnxModelRef> {
  const stat = await statIfExists(fs, absModelPath)
  if (!stat?.isFile()) {
    throw new Error(`Model file not found: ${absModelPath}`)
  }
  const dataPath = `${absModelPath}.data`
  const dataStat = await statIfExists(fs, dataPath)
  const hasData = dataStat?.isFile() === true
  const id = (s: typeof stat) => `${String(s.ino)}:${String(s.size)}:${String(s.mtimeMs)}`
  const key = `${absModelPath}:${id(stat)}${hasData ? `+${id(dataStat)}` : ''}`
  if (!withBytes) return { key }
  const bytes = await fs.readFile(absModelPath) as Uint8Array
  if (!hasData) return { key, bytes }
  const data = await fs.readFile(dataPath) as Uint8Array
  return { key, bytes, externalData: [{ path: dataPath.slice(dataPath.lastIndexOf('/') + 1), data }] }
}

async function handleOnnxRun(
  ctx: HostCommandContext,
  opts: OnnxCommandsOptions,
): Promise<number> {
  const args = ctx.args
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
    await writeStreamBytes(ctx.stdout, encoder.encode(USAGE))
    return 0
  }

  const sub = args[0]!
  const cwd = resolveGuestPath('/', ctx.cwd || '/')
  const wasmUrl = await opts.getWasmUrl()
  const progress = createStderrProgressWriter(ctx.stderr)

  const runWorker = async (req: OnnxRunRequest): Promise<OnnxRunResponse> => {
    try {
      return await opts.runWorker(req, {
        transferInput: true,
        signal: ctx.signal,
        onProgress: progress.write,
        ...(opts.workerEntryUrl !== undefined ? { workerEntryUrl: opts.workerEntryUrl } : {}),
      })
    } finally {
      await progress.flush()
    }
  }

  // Send only the model key first; read and send the model bytes when the Worker has no session for it.
  const runWithModel = async (absModel: string, build: (model: OnnxModelRef) => OnnxRunRequest): Promise<OnnxRunResponse> => {
    const res = await runWorker(build(await modelRef(opts.fs, absModel, false)))
    return res.modelMissing ? await runWorker(build(await modelRef(opts.fs, absModel, true))) : res
  }

  if (sub === 'info') {
    const asJson = args.includes('--json')
    const res = await runWorker({ op: 'info' })
    if (!res.ok || !res.info) {
      await writeStreamBytes(ctx.stderr, encoder.encode(`onnx-run: ${res.error ?? 'info failed'}\n`))
      return 1
    }
    const text = asJson
      ? `${JSON.stringify(res.info, null, 2)}\n`
      : [
        `onnxruntime-web ${res.info.version}`,
        `providers: ${res.info.providers.join(', ')}`,
        `webgpu: ${res.info.webgpuAvailable ? 'available' : 'unavailable'}`,
        ...(res.info.adapterInfo ? [`adapter: ${JSON.stringify(res.info.adapterInfo)}`] : []),
        '',
      ].join('\n')
    await writeStreamBytes(ctx.stdout, encoder.encode(text))
    return 0
  }

  if (sub === 'inspect') {
    let modelArg: string | undefined
    let provider: OnnxProviderChoice = 'auto'
    let asJson = false
    for (let i = 1; i < args.length; i += 1) {
      const tok = args[i]!
      if (tok === '--json') asJson = true
      else if (tok === '--provider' && i + 1 < args.length) provider = parseProvider(args[++i])
      else if (tok.startsWith('-')) {
        await writeStreamBytes(ctx.stderr, encoder.encode(`onnx-run inspect: unknown option "${tok}"\n`))
        return 2
      } else if (!modelArg) {
        modelArg = tok
      }
    }
    if (!modelArg) {
      await writeStreamBytes(ctx.stderr, encoder.encode('onnx-run inspect: missing <model.onnx>\n'))
      return 2
    }
    const absModel = resolveGuestPath(cwd, modelArg)
    assertSharedPath(absModel)
    const res = await runWithModel(absModel, model => ({ op: 'inspect', wasmUrl, model, provider }))
    if (!res.ok || !res.inspect) {
      await writeStreamBytes(ctx.stderr, encoder.encode(`onnx-run inspect: ${res.error ?? 'failed'}\n`))
      return 1
    }
    const text = asJson
      ? `${JSON.stringify(res.inspect, null, 2)}\n`
      : [
        `provider: ${res.inspect.provider}`,
        'inputs:',
        ...res.inspect.inputs.map(x => `  - ${x.name}: ${x.type ?? '?'}[${(x.shape ?? []).join(', ')}]`),
        'outputs:',
        ...res.inspect.outputs.map(x => `  - ${x.name}: ${x.type ?? '?'}[${(x.shape ?? []).join(', ')}]`),
        '',
      ].join('\n')
    await writeStreamBytes(ctx.stdout, encoder.encode(text))
    return 0
  }

  if (sub === 'run') {
    let modelArg: string | undefined
    let inArg: string | undefined
    let outArg: string | undefined
    let outputsArg: string | undefined
    let provider: OnnxProviderChoice = 'auto'
    for (let i = 1; i < args.length; i += 1) {
      const tok = args[i]!
      if ((tok === '--in' || tok === '-i') && i + 1 < args.length) inArg = args[++i]
      else if ((tok === '--out' || tok === '-o') && i + 1 < args.length) outArg = args[++i]
      else if (tok === '--outputs' && i + 1 < args.length) outputsArg = args[++i]
      else if (tok === '--provider' && i + 1 < args.length) provider = parseProvider(args[++i])
      else if (tok.startsWith('-')) {
        await writeStreamBytes(ctx.stderr, encoder.encode(`onnx-run run: unknown option "${tok}"\n`))
        return 2
      } else if (!modelArg) {
        modelArg = tok
      }
    }
    if (!modelArg || !inArg) {
      await writeStreamBytes(ctx.stderr, encoder.encode('onnx-run run: expected <model.onnx> --in <inputs.npz|inputs.json|->\n'))
      return 2
    }

    const absModel = resolveGuestPath(cwd, modelArg)
    assertSharedPath(absModel)

    let inputBytes: Uint8Array
    let inputFormat: 'npz' | 'json'
    if (inArg === '-') {
      inputBytes = await readStdinBytes(ctx)
      // Detect ZIP/NPZ magic ("PK") vs JSON.
      inputFormat = inputBytes.byteLength >= 2 && inputBytes[0] === 0x50 && inputBytes[1] === 0x4b ? 'npz' : 'json'
    } else {
      const absIn = resolveGuestPath(cwd, inArg)
      assertSharedPath(absIn)
      const inStat = await statIfExists(opts.fs, absIn)
      if (!inStat?.isFile()) {
        await writeStreamBytes(ctx.stderr, encoder.encode(`onnx-run run: input file not found: ${absIn}\n`))
        return 1
      }
      inputBytes = await opts.fs.readFile(absIn) as Uint8Array
      inputFormat = inferFormat(absIn, 'npz')
    }

    let absOut: string | null = null
    let outputFormat: 'npz' | 'json' = 'json'
    if (outArg && outArg !== '-') {
      absOut = resolveGuestPath(cwd, outArg)
      assertSharedPath(absOut)
      assertWritableGuestPath(absOut, ctx.env)
      outputFormat = inferFormat(absOut, inputFormat)
    }

    const outputNames = outputsArg
      ? outputsArg.split(',').map(s => s.trim()).filter(Boolean)
      : undefined

    const res = await runWithModel(absModel, model => ({
      op: 'run',
      wasmUrl,
      model,
      inputBytes,
      inputFormat,
      outputFormat,
      outputNames,
      provider,
    }))
    if (!res.ok || !res.outputBytes) {
      await writeStreamBytes(ctx.stderr, encoder.encode(`onnx-run run: ${res.error ?? 'inference failed'}\n`))
      return 1
    }

    if (absOut !== null) {
      await writeSharedFile(opts.fs, absOut, res.outputBytes, { mkdirp: true })
      await opts.dropCaches()
    } else {
      await writeStreamBytes(ctx.stdout, res.outputBytes)
    }
    return 0
  }

  await writeStreamBytes(ctx.stderr, encoder.encode(`onnx-run: unknown subcommand "${sub}"\n${USAGE}`))
  return 2
}

export function buildOnnxCommands(opts: OnnxCommandsOptions): CommandsOption {
  return {
    'onnx-run': async (ctx: HostCommandContext): Promise<number> => {
      try {
        return await handleOnnxRun(ctx, opts)
      } catch (error) {
        if (error instanceof OutsideSharedPathError) {
          return await reportOutsideSharedPath('onnx-run', ctx, error)
        }
        const msg = error instanceof Error ? error.message : String(error)
        await writeStreamBytes(ctx.stderr, encoder.encode(`onnx-run: ${msg}\n`))
        return 1
      }
    },
  }
}
