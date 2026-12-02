/**
 * Public facade for the on-demand ONNX Runtime Web capability module (`onnx-run` & Python `onnxruntime`).
 */
import type { CommandsOption } from 'unkernel/web'
import { createEphemeralWorkerPool, transferableBytes, type EphemeralRunOptions } from '../../vm/ephemeral-worker.ts'
import { buildOnnxCommands, type OnnxCommandsOptions } from './commands.ts'
import { onnxGuestInit } from './python-shim.ts'
import type { OnnxRunRequest, OnnxRunResponse } from './runner.ts'

export type { OnnxRunRequest, OnnxRunResponse }
export { onnxGuestInit }

const pool = createEphemeralWorkerPool<OnnxRunRequest, OnnxRunResponse>({
  name: 'dsh-onnx-wasm',
  browserScriptRelUrl: './onnx-worker.js',
  nodeEntryUrl: new URL('./worker.ts', import.meta.url),
  defaultIdleMs: 15_000,
  // Transfer only model buffers; inputs are cloned so the caller can resend them after `modelMissing`.
  prepareRequest(req) {
    if (req.op === 'info' || req.model.bytes === undefined) return { req, transfer: [] }
    const bytes = transferableBytes(req.model.bytes)
    const externalData = req.model.externalData?.map(e => ({ path: e.path, data: transferableBytes(e.data) }))
    return {
      req: { ...req, model: { ...req.model, bytes, externalData } },
      transfer: [bytes.buffer, ...(externalData ?? []).map(e => e.data.buffer)],
    }
  },
})

export const runOnnxWorker = (req: OnnxRunRequest, opts?: EphemeralRunOptions): Promise<OnnxRunResponse> =>
  pool.run(req, opts)

export const terminateOnnxWorker = (): Promise<void> => pool.terminate()

export const isOnnxWorkerAlive = (): boolean => pool.isAlive()

export function createOnnxCommands(opts: Omit<OnnxCommandsOptions, 'runWorker'>): CommandsOption {
  return buildOnnxCommands({ ...opts, runWorker: runOnnxWorker })
}
