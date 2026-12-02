/**
 * Guest `dsoffice`, `soffice`, and `libreoffice` `HostCommand` handlers (`kwcmd` vsock port 1020).
 */
import type { CommandsOption, HostCommandContext } from 'unkernel/web'
import type { EphemeralRunOptions } from '../../vm/ephemeral-worker.ts'
import {
  assertSharedPath, assertWritableGuestPath, OutsideSharedPathError, reportOutsideSharedPath, statIfExists, writeSharedFile, type SharedFileIO,
  createStderrProgressWriter,
  extOfPath,
  resolveGuestPath,
  stemOfPath,
  writeStreamBytes,
} from '../../vm/guest-paths.ts'
import {
  CONVERSION_FORMATS,
  IMAGE_FORMATS,
  OfficeWorkerError,
  type OfficeErrorCode,
  type OfficeJobRequest,
  type OfficeJobResponse,
  type OfficeWasmSource,
} from './runner.ts'

export interface OfficeCommandsOptions {
  readonly fs: SharedFileIO
  readonly dropCaches: () => Promise<void>
  readonly getSource: () => Promise<OfficeWasmSource | null> | OfficeWasmSource | null
  readonly runWorker: <R extends OfficeJobRequest>(req: R, opts?: EphemeralRunOptions) => Promise<Extract<OfficeJobResponse, { op: R['op'] }>>
  readonly workerEntryUrl?: string
}

const encoder = new TextEncoder()

function parseDsOfficeFlags(args: readonly string[]): { positionals: string[]; flags: Map<string, string | boolean> } {
  const positionals: string[] = []
  const flags = new Map<string, string | boolean>()
  const boolFlags = new Set(['json'])

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq)
    if (boolFlags.has(name) && eq === -1) {
      flags.set(name, true)
      continue
    }
    const val = eq === -1 ? args[++i] : arg.slice(eq + 1)
    if (val === undefined) throw new TypeError(`Option --${name} requires an argument.`)
    flags.set(name, val)
  }
  return { positionals, flags }
}

async function handleDsOffice(ctx: HostCommandContext, opts: OfficeCommandsOptions): Promise<number> {
  const source = await opts.getSource()
  const progress = createStderrProgressWriter(ctx.stderr)
  const workerOpts: EphemeralRunOptions = {
    transferInput: true,
    signal: ctx.signal,
    onProgress: progress.write,
    ...(opts.workerEntryUrl !== undefined ? { workerEntryUrl: opts.workerEntryUrl } : {}),
  }

  try {
    const { positionals, flags } = parseDsOfficeFlags(ctx.args)
    const command = positionals[0] ?? ''
    if (positionals.length !== 1 || !['capabilities', 'convert', 'recalculate', 'render'].includes(command)) {
      throw new TypeError(
        'Usage: dsoffice capabilities [--json] | render --input <file> --output-dir <fresh-directory> [--pages all|1,3] [--sheet <name> --range A1:D20] [--dpi 144] | convert --input <file> --output <file> [--sheet <name>] | recalculate --input <workbook> --output <xlsx|ods>',
      )
    }

    if (command === 'capabilities') {
      const disc = await opts.runWorker({ op: 'discover', source }, workerOpts)
      const payload = {
        runtime: { backend: disc.backend, version: disc.version },
        conversions: CONVERSION_FORMATS,
        imageRendering: {
          inputs: IMAGE_FORMATS,
          output: 'png',
          officeBackend: disc.wasmAvailable ? 'libreoffice' : 'unavailable',
          pdfBackend: disc.wasmAvailable ? 'pdfium' : 'poppler',
          maxPages: 100,
          maxPixels: 16777216,
          maxDimension: 8192,
        },
        csv: { sheet: 'exact name; required when the input has multiple worksheets', encoding: 'UTF-8', delimiter: ',' },
        recalculation: {
          inputs: ['xls', 'xlsx', 'ods'],
          outputs: ['xlsx', 'ods'],
          preservesFormulas: true,
          available: disc.wasmAvailable,
        },
      }
      await writeStreamBytes(ctx.stdout, encoder.encode(`${JSON.stringify(payload)}\n`))
      return 0
    }

    const rawInput = flags.get('input')
    if (typeof rawInput !== 'string' || !rawInput) throw new TypeError('--input is required.')
    const inputPath = resolveGuestPath(ctx.cwd, rawInput)
    const extension = extOfPath(inputPath)
    const { fs } = opts
    assertSharedPath(inputPath)
    const st = await statIfExists(fs, inputPath)
    if (!st?.isFile() || st.size === 0) {
      throw new OfficeWorkerError('invalid-document', `Input '${inputPath}' must be a nonempty regular file.`)
    }
    const bytes = await fs.readFile(inputPath) as Uint8Array

    if (command === 'render') {
      const rawOutDir = flags.get('output-dir')
      if (typeof rawOutDir !== 'string' || !rawOutDir) throw new TypeError('render requires --output-dir.')
      const outputDir = resolveGuestPath(ctx.cwd, rawOutDir)
      assertWritableGuestPath(outputDir, ctx.env)
      const existing = await statIfExists(fs, outputDir)
      if (existing !== undefined) {
        throw new OfficeWorkerError('invalid-output', `Output directory '${outputDir}' must not already exist.`)
      }
      const pageText = flags.get('pages')
      const pages = typeof pageText === 'string'
        ? (pageText === 'all' ? 'all' : pageText.split(',').map(Number))
        : undefined
      const sheet = typeof flags.get('sheet') === 'string' ? (flags.get('sheet') as string) : undefined
      const range = typeof flags.get('range') === 'string' ? (flags.get('range') as string) : undefined
      const dpi = typeof flags.get('dpi') === 'string' ? Number(flags.get('dpi')) : 144
      const maxPages = typeof flags.get('max-pages') === 'string' ? Number(flags.get('max-pages')) : 100
      const maxPixels = typeof flags.get('max-pixels') === 'string' ? Number(flags.get('max-pixels')) : 16 * 1024 * 1024
      const maxDimension = typeof flags.get('max-dimension') === 'string' ? Number(flags.get('max-dimension')) : 8192

      const res = await opts.runWorker(
        {
          op: 'renderImages',
          source,
          bytes,
          extension,
          ...(pages !== undefined ? { pages } : {}),
          ...(sheet !== undefined ? { sheet } : {}),
          ...(range !== undefined ? { range } : {}),
          dpi,
          maxPages,
          maxPixels,
          maxDimension,
          maxOutputBytes: 128 * 1024 * 1024,
          timeoutMs: 120_000,
        },
        workerOpts,
      )

      await fs.mkdir(outputDir, { recursive: true, mode: 0o700 })
      const images = []
      for (const item of res.images) {
        const path = `${outputDir.replace(/\/+$/, '')}/${item.meta.fileName}`
        await writeSharedFile(fs, path, item.png, { mode: 0o600 })
        const { fileName: _fn, ...rest } = item.meta
        images.push({ ...rest, path })
      }
      const manifest = {
        schemaVersion: 1,
        backend: res.backend,
        rasterEngine: res.rasterEngine,
        source: 'saved',
        inputPath,
        sourceSha256: res.sourceSha256,
        dpi: res.dpi,
        pageCount: res.pageCount,
        images,
        missingFonts: res.missingFonts,
      }
      await writeSharedFile(
        fs,
        `${outputDir.replace(/\/+$/, '')}/manifest.json`,
        encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`),
        { mode: 0o600 },
      )
      await opts.dropCaches()
      await writeStreamBytes(ctx.stdout, encoder.encode(`${JSON.stringify(manifest)}\n`))
      return 0
    }

    const rawOutput = flags.get('output')
    if (typeof rawOutput !== 'string' || !rawOutput) throw new TypeError('--input and --output are required.')
    const outputPath = resolveGuestPath(ctx.cwd, rawOutput)
    assertWritableGuestPath(outputPath, ctx.env)
    const format = extOfPath(outputPath)
    const sheet = typeof flags.get('sheet') === 'string' ? (flags.get('sheet') as string) : undefined
    const res = await opts.runWorker(
      {
        op: 'convert',
        source,
        bytes,
        extension,
        format,
        recalculate: command === 'recalculate',
        ...(sheet !== undefined ? { sheet } : {}),
      },
      workerOpts,
    )
    await writeSharedFile(fs, outputPath, res.output, { mkdirp: true })
    await opts.dropCaches()
    await writeStreamBytes(
      ctx.stdout,
      encoder.encode(`${JSON.stringify({ backend: res.backend, missingFonts: res.missingFonts, outputPath })}\n`),
    )
    return 0
  } catch (err) {
    await progress.flush()
    if (err instanceof OutsideSharedPathError) return await reportOutsideSharedPath('dsoffice', ctx, err)
    const code: OfficeErrorCode | 'invalid-arguments' = err instanceof OfficeWorkerError
      ? err.code
      : err instanceof TypeError
        ? 'invalid-arguments'
        : 'failed'
    const message = err instanceof Error ? err.message : String(err)
    await writeStreamBytes(ctx.stderr, encoder.encode(`${JSON.stringify({ code, error: message })}\n`))
    return 1
  } finally {
    await progress.flush()
  }
}

async function handleSoffice(tool: 'soffice' | 'libreoffice', ctx: HostCommandContext, opts: OfficeCommandsOptions): Promise<number> {
  const source = await opts.getSource()
  const progress = createStderrProgressWriter(ctx.stderr)
  const workerOpts: EphemeralRunOptions = {
    transferInput: true,
    signal: ctx.signal,
    onProgress: progress.write,
    ...(opts.workerEntryUrl !== undefined ? { workerEntryUrl: opts.workerEntryUrl } : {}),
  }

  const args = ctx.args
  if (args.includes('--version') || args.includes('-v')) {
    const disc = await opts.runWorker({ op: 'discover', source }, workerOpts)
    await writeStreamBytes(ctx.stdout, encoder.encode(`LibreOffice 26.8.0.3 (${disc.backend} ${disc.version})\n`))
    return 0
  }
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    await writeStreamBytes(
      ctx.stdout,
      encoder.encode('Usage: soffice [--headless] --convert-to <format> [--outdir <dir>] <file...>\n'),
    )
    return 0
  }

  let convertTo: string | null = null
  let outDir = resolveGuestPath('/', ctx.cwd || '/')
  const inputs: string[] = []

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!
    if (a === '--convert-to') {
      const spec = args[++i]
      if (!spec) {
        await writeStreamBytes(ctx.stderr, encoder.encode('Error: --convert-to requires a format argument\n'))
        return 1
      }
      convertTo = spec.split(':')[0]!.toLowerCase()
    } else if (a.startsWith('--convert-to=')) {
      convertTo = a.slice('--convert-to='.length).split(':')[0]!.toLowerCase()
    } else if (a === '--outdir') {
      const dir = args[++i]
      if (!dir) {
        await writeStreamBytes(ctx.stderr, encoder.encode('Error: --outdir requires a directory argument\n'))
        return 1
      }
      outDir = resolveGuestPath(ctx.cwd, dir)
    } else if (a.startsWith('--outdir=')) {
      outDir = resolveGuestPath(ctx.cwd, a.slice('--outdir='.length))
    } else if (a.startsWith('-')) {
      continue
    } else {
      inputs.push(resolveGuestPath(ctx.cwd, a))
    }
  }

  if (!convertTo || inputs.length === 0) {
    await writeStreamBytes(
      ctx.stderr,
      encoder.encode('Error: expected --convert-to <format> and at least one input file\n'),
    )
    return 1
  }

  try {
    for (const path of inputs) assertSharedPath(path)
    assertWritableGuestPath(outDir, ctx.env)
    const { fs } = opts
    for (const inputPath of inputs) {
      const st = await statIfExists(fs, inputPath)
      if (!st?.isFile()) {
        await writeStreamBytes(ctx.stderr, encoder.encode(`Error: source file could not be loaded: ${inputPath}\n`))
        return 1
      }
      const bytes = await fs.readFile(inputPath) as Uint8Array
      const extension = extOfPath(inputPath)
      const outputPath = `${outDir.replace(/\/+$/, '')}/${stemOfPath(inputPath)}.${convertTo}`
      assertWritableGuestPath(outputPath, ctx.env)
      const res = await opts.runWorker(
        {
          op: 'convert',
          source,
          bytes,
          extension,
          format: convertTo,
          recalculate: false,
        },
        workerOpts,
      )
      await writeSharedFile(fs, outputPath, res.output, { mkdirp: true })
      await opts.dropCaches()
      await writeStreamBytes(ctx.stdout, encoder.encode(`convert ${inputPath} -> ${outputPath} using filter : ${convertTo}\n`))
    }
    return 0
  } catch (err) {
    await progress.flush()
    if (err instanceof OutsideSharedPathError) return await reportOutsideSharedPath(tool, ctx, err)
    await writeStreamBytes(ctx.stderr, encoder.encode(`Error: ${err instanceof Error ? err.message : String(err)}\n`))
    return 1
  } finally {
    await progress.flush()
  }
}

export function buildOfficeCommands(opts: OfficeCommandsOptions): CommandsOption {
  return {
    dsoffice: ctx => handleDsOffice(ctx, opts),
    soffice: ctx => handleSoffice('soffice', ctx, opts),
    libreoffice: ctx => handleSoffice('libreoffice', ctx, opts),
  }
}
