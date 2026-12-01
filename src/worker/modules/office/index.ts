/**
 * Public facade for the on-demand Office WASM / `reamkit` capability module (`dsoffice`, `soffice`,
 * `libreoffice`, and Host `@deepseek-ai/libreoffice-kit`).
 */
import type { CommandsOption } from 'unkernel/web'
import { resolveDistrosUrl } from '../../../shared/protocol.ts'
import { getDistroManifest } from '../../vm/boot.ts'
import { createEphemeralWorkerPool, transferableBytes, type EphemeralRunOptions } from '../../vm/ephemeral-worker.ts'
import type { GuestFsClient } from '../../vm/fs-client.ts'
import { buildOfficeCommands } from './commands.ts'
import {
  OfficeWorkerError,
  type OfficeErrorCode,
  type OfficeJobRequest,
  type OfficeJobResponse,
} from './runner.ts'

let overrideWasmBaseUrl: string | undefined

export function setOfficeWasmBaseUrl(url: string | undefined): void {
  overrideWasmBaseUrl = url
}

export async function resolveOfficeWasmBaseUrl(): Promise<string> {
  if (overrideWasmBaseUrl !== undefined) return overrideWasmBaseUrl
  const isBrowserWorker = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope
  if (!isBrowserWorker) return ''
  try {
    const manifest = await getDistroManifest()
    if (manifest.libreoffice?.base) {
      const base = resolveDistrosUrl(manifest.libreoffice.base, self.location.href, manifest.distrosBase)
      return base.endsWith('/') ? base : `${base}/`
    }
  } catch {
    // Fall back to default relative path if distro-manifest.json is unavailable.
  }
  return resolveDistrosUrl('wasm/libreoffice/', self.location.href)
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
  readonly getFsClient: () => Promise<GuestFsClient>
  readonly getWasmBaseUrl?: () => Promise<string> | string
  readonly workerEntryUrl?: string
}): CommandsOption {
  return buildOfficeCommands({
    getFsClient: opts.getFsClient,
    getWasmBaseUrl: opts.getWasmBaseUrl ?? resolveOfficeWasmBaseUrl,
    runWorker: runOfficeWorker,
    ...(opts.workerEntryUrl !== undefined ? { workerEntryUrl: opts.workerEntryUrl } : {}),
  })
}
