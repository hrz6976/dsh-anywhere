/** Ephemeral sub-Worker entry for `@ffmpeg/core` (`ffmpeg` / `ffprobe`). */
import { bindWorkerEntry } from '../../vm/ephemeral-worker.ts'
import { runFfmpegInMemory, type FfmpegRunRequest, type FfmpegRunResponse } from './runner.ts'

bindWorkerEntry<FfmpegRunRequest, FfmpegRunResponse>(async (req, onProgress) => {
  const res = await runFfmpegInMemory(req, onProgress)
  return {
    res,
    transfer: [
      res.stdout.buffer as ArrayBuffer,
      res.stderr.buffer as ArrayBuffer,
      ...res.outputs.map(o => o.data.buffer as ArrayBuffer),
    ],
  }
})
