/** Ephemeral sub-Worker entry for LibreOffice WASM (`soffice`) & `reamkit` fallback. */
import { bindWorkerEntry } from '../../vm/ephemeral-worker.ts'
import { OfficeWorkerError, runOfficeJob, type OfficeJobRequest, type OfficeJobResponse } from './runner.ts'

bindWorkerEntry<OfficeJobRequest, OfficeJobResponse>(
  async (req, onProgress) => {
    const res = await runOfficeJob(req, onProgress)
    const transfer: ArrayBuffer[] = []
    if (res.op === 'convert') {
      transfer.push(res.output.buffer as ArrayBuffer)
    } else if (res.op === 'renderImages') {
      for (const img of res.images) transfer.push(img.png.buffer as ArrayBuffer)
    }
    return { res, transfer }
  },
  err => (err instanceof OfficeWorkerError ? err.code : 'failed'),
)
