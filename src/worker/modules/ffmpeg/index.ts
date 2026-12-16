/**
 * Public facade for the on-demand FFmpeg WASM capability module (`ffmpeg` & `ffprobe`).
 */
import type { CommandsOption } from 'unkernel/web'
import { releaseIdleRuntimes } from '../../vm/boot.ts'
import { createEphemeralWorkerPool, transferableBytes, type EphemeralRunOptions } from '../../vm/ephemeral-worker.ts'
import { buildFfmpegCommands, type FfmpegCommandsOptions } from './commands.ts'
import type { FfmpegRunRequest, FfmpegRunResponse } from './runner.ts'

export type { FfmpegRunRequest, FfmpegRunResponse }

const pool = createEphemeralWorkerPool<FfmpegRunRequest, FfmpegRunResponse>({
  name: 'dsh-ffmpeg-wasm',
  browserScriptRelUrl: './ffmpeg-worker.js',
  nodeEntryUrl: new URL('./worker.ts', import.meta.url),
  defaultIdleMs: 5_000,
  prepareRequest(req) {
    const stdin = transferableBytes(req.stdin)
    const files = req.files.map(f => ({ path: f.path, data: transferableBytes(f.data) }))
    return {
      req: { ...req, stdin, files },
      transfer: [...new Set([stdin.buffer, ...files.map(f => f.data.buffer)])],
    }
  },
})

export async function runFfmpegWorker(req: FfmpegRunRequest, opts?: EphemeralRunOptions): Promise<FfmpegRunResponse> {
  opts?.signal?.throwIfAborted()
  await releaseIdleRuntimes()
  return pool.run(req, opts)
}

export const terminateFfmpegWorker = (): Promise<void> => pool.terminate()

export const isFfmpegWorkerAlive = (): boolean => pool.isAlive()

export function createFfmpegCommands(opts: Omit<FfmpegCommandsOptions, 'runWorker'>): CommandsOption {
  return buildFfmpegCommands({ ...opts, runWorker: runFfmpegWorker })
}
