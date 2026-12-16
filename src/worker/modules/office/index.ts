/**
 * Public facade for the on-demand Office WASM / `reamkit` capability module (`dsoffice`, `soffice`,
 * `libreoffice`, and Host `@deepseek-ai/libreoffice-kit`).
 */
import type { CommandsOption } from 'unkernel/web'
import { resolveDistrosUrl } from '../../../shared/protocol.ts'
import { getDistroManifest } from '../../vm/boot.ts'
import { createEphemeralWorkerPool, transferableBytes, WorkerCrashError, type EphemeralRunOptions } from '../../vm/ephemeral-worker.ts'
import { fetchAsset } from '../../vm/fetch-asset.ts'
import { extractTarStream } from '../../vm/tar-gz.ts'
import { buildOfficeCommands, type OfficeCommandsOptions } from './commands.ts'
import {
  validateOutputBytes,
  OfficeWorkerError,
  type OfficeErrorCode,
  type OfficeJobRequest,
  type OfficeJobResponse,
  type OfficeWasmSource,
} from './runner.ts'

export async function resolveOfficeSource(): Promise<OfficeWasmSource | null> {
  const isBrowserWorker = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope
  if (!isBrowserWorker) return null
  try {
    const manifest = await getDistroManifest()
    const fonts = manifest.packages.fonts
    const engine = manifest.libreoffice
    if (!engine?.wasm || !fonts) return null
    const url = (path: string) => resolveDistrosUrl(path, self.location.href, manifest.distrosBase)
    return {
      ...engine,
      wasm: url(engine.wasm), data: url(engine.data), loader: url(engine.loader), metadata: url(engine.metadata),
      fontArchiveUrl: resolveDistrosUrl(fonts.url, self.location.href, manifest.distrosBase),
      fontArchiveSha256: fonts.sha256,
    }
  } catch {
    return null
  }
}

const pool = createEphemeralWorkerPool<OfficeJobRequest, OfficeJobResponse>({
  name: 'dsh-office-wasm',
  browserScriptRelUrl: './office-worker.js',
  nodeEntryUrl: new URL('./worker.ts', import.meta.url),
  defaultIdleMs: 5_000,
  prepareRequest(req) {
    if ('bytes' in req) {
      const copy = transferableBytes(req.bytes)
      return { req: { ...req, bytes: copy }, transfer: [copy.buffer] }
    }
    return { req, transfer: [] }
  },
  mapError: (code, msg) => new OfficeWorkerError((code as OfficeErrorCode | undefined) ?? 'failed', msg),
})

// WebKit can terminate the WASM worker without delivering a job response. Load
// Ream independently in the Host so recovery doesn't need another nested worker.
async function recoverPdf(
  req: Extract<OfficeJobRequest, { op: 'convert' }>,
  source: OfficeWasmSource,
  signal?: AbortSignal,
): Promise<Extract<OfficeJobResponse, { op: 'convert' }>> {
  signal?.throwIfAborted()
  const url = new URL('./office-ream.js' + self.location.search, self.location.href)
  const { Ream } = await import(url.href) as typeof import('./ream.ts')

  // Use the packaged CJK TrueType font. Without fontBytes Ream contacts a font CDN.
  const digest = source.fontArchiveSha256.match(/../g)!.map(hex => Number.parseInt(hex, 16))
  const response = await fetchAsset(source.fontArchiveUrl, {
    integrity: 'sha256-' + btoa(String.fromCharCode(...digest)), signal,
  })
  if (!response.ok || !response.body) throw new OfficeWorkerError('unavailable', 'Shared font archive is missing.')
  const path = 'usr/share/fonts/dsh/LXGWWenKai-Regular.ttf'
  const fonts = await extractTarStream(response.body.pipeThrough(new DecompressionStream('gzip')), name => name === path)
  const fontBytes = fonts.get(path)
  if (!fontBytes) throw new OfficeWorkerError('unavailable', 'Missing shared font: LXGWWenKai-Regular.ttf')
  signal?.throwIfAborted()
  const output = await Ream.parse(req.bytes).convert('pdf', { fontBytes })
  signal?.throwIfAborted()
  if (output.byteLength > (req.maxOutputBytes ?? 128 * 1024 * 1024)) {
    throw new OfficeWorkerError('output-too-large', 'Converted output exceeds maxOutputBytes.')
  }
  validateOutputBytes(output, 'pdf')
  return { op: 'convert', backend: 'reamkit', output, missingFonts: [] }
}

export async function runOfficeWorker<R extends OfficeJobRequest>(
  req: R,
  opts?: EphemeralRunOptions,
): Promise<Extract<OfficeJobResponse, { op: R['op'] }>> {
  type Result = Extract<OfficeJobResponse, { op: R['op'] }>
  const recoverable = req.op === 'convert' && req.source !== null && req.format === 'pdf' && !req.recalculate && req.sheet === undefined
    && ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].includes(req.extension)
  try {
    // Transferring ownership would lose the only copy if WebKit terminates the worker.
    return await pool.run(req, recoverable ? { ...opts, transferInput: false } : opts) as Result
  } catch (err) {
    if (!(err instanceof WorkerCrashError)) throw err
    if (!recoverable) throw new OfficeWorkerError('failed', err.message, { cause: err })
    return await recoverPdf(req, req.source, opts?.signal) as Result
  }
}

export const terminateOfficeWorker = (): Promise<void> => pool.terminate()

export const isOfficeWorkerAlive = (): boolean => pool.isAlive()

export function createOfficeCommands(opts: {
  readonly fs: OfficeCommandsOptions['fs']
  readonly dropCaches: () => Promise<void>
  readonly getSource?: () => Promise<OfficeWasmSource | null> | OfficeWasmSource | null
  readonly workerEntryUrl?: string
}): CommandsOption {
  return buildOfficeCommands({
    fs: opts.fs,
    dropCaches: opts.dropCaches,
    getSource: opts.getSource ?? resolveOfficeSource,
    runWorker: runOfficeWorker,
    ...(opts.workerEntryUrl !== undefined ? { workerEntryUrl: opts.workerEntryUrl } : {}),
  })
}
