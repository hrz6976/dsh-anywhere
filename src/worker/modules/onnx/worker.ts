/** Ephemeral sub-Worker entry for `onnxruntime-web` (WebGPU + Wasm SIMD). */
import { bindWorkerEntry } from '../../vm/ephemeral-worker.ts'
import { runOnnxInWorker, type OnnxRunRequest, type OnnxRunResponse } from './runner.ts'

bindWorkerEntry<OnnxRunRequest, OnnxRunResponse>(async (req, onProgress) => {
  const res = await runOnnxInWorker(req, onProgress)
  return {
    res,
    transfer: res.outputBytes ? [res.outputBytes.buffer as ArrayBuffer] : [],
  }
})
