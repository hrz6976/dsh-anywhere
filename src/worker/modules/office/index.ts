/**
 * Public facade for the on-demand Office WASM / `reamkit` capability module (`dsoffice`, `soffice`,
 * `libreoffice`, and Host `@deepseek-ai/libreoffice-kit`).
 */
import type { CommandsOption } from 'unkernel/web'
import { resolveDistrosUrl } from '../../../shared/protocol.ts'
import { getDistroManifest } from '../../vm/boot.ts'
import { createEphemeralWorkerPool, transferableBytes, type EphemeralRunOptions } from '../../vm/ephemeral-worker.ts'
import { buildOfficeCommands, type OfficeCommandsOptions } from './commands.ts'
import {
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
    if (!manifest.libreoffice?.archive || !fonts) return null
    return {
      archiveUrl: resolveDistrosUrl(manifest.libreoffice.archive, self.location.href, manifest.distrosBase),
      version: manifest.libreoffice.version,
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

export async function runOfficeWorker<R extends OfficeJobRequest>(
  req: R,
  opts?: EphemeralRunOptions,
): Promise<Extract<OfficeJobResponse, { op: R['op'] }>> {
  return await pool.run(req, opts) as Extract<OfficeJobResponse, { op: R['op'] }>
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
