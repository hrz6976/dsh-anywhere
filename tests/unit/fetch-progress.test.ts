import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import {
  DownloadProgressTracker,
  formatByteSize,
  readResponseBytes,
} from '../../src/worker/vm/fetch-progress.ts'
import { createStderrProgressWriter } from '../../src/worker/vm/guest-paths.ts'
import { setVmAssetReporter } from '../../src/worker/vm/assets.ts'
import type { ComponentDownload } from '../../src/shared/protocol.ts'
import { runFfmpegWorker, terminateFfmpegWorker } from '../../src/worker/modules/ffmpeg/index.ts'

describe('On-demand R2 fetch progress reporting', () => {
  afterAll(async () => {
    await terminateFfmpegWorker()
  })

  it('formats byte sizes and emits throttled single-file and multi-file batch progress', async () => {
    expect(formatByteSize(512)).toBe('512 B')
    expect(formatByteSize(4096)).toBe('4 KB')
    expect(formatByteSize(15 * 1024 * 1024)).toBe('15.0 MB')

    const lines: string[] = []
    const tracker = new DownloadProgressTracker('[office]', 'LibreOffice runtime', { log: m => lines.push(m) }, {
      expectedResponses: 2,
      intervalMs: 0,
    })
    tracker.start()
    expect(lines).toEqual(['[office] Fetching LibreOffice runtime...'])

    // Before all expected response headers arrive, omit percentage so it cannot jump backwards.
    tracker.addTotal(1024 * 1024)
    tracker.addLoaded(512 * 1024)
    expect(lines.at(-1)).toBe('[office] Fetching LibreOffice runtime: 512 KB')

    // Once all response headers are accounted for, include total and percentage.
    tracker.addTotal(1024 * 1024)
    tracker.addLoaded(512 * 1024)
    expect(lines.at(-1)).toBe('[office] Fetching LibreOffice runtime: 1.0 MB / 2.0 MB (50%)')

    tracker.initializing()
    expect(lines.at(-1)).toBe('[office] Initializing LibreOffice runtime (1.0 MB)...')
  })

  it('reports byte counts independently of shell throttling and waits for every response total', () => {
    const samples: Array<[number, number | undefined]> = []
    const lines: string[] = []
    const tracker = new DownloadProgressTracker('[dsh]', 'office', {
      log: line => lines.push(line),
      report: ({ progress }) => { if (progress) samples.push([progress.loaded, progress.total]) },
    }, {
      expectedResponses: 2,
      intervalMs: 60_000,
    })
    tracker.start()
    tracker.addTotal(100)
    tracker.addLoaded(100)
    tracker.addTotal(300)
    tracker.addLoaded(300)
    expect(samples).toEqual([[0, undefined], [100, undefined], [400, 400]])
    expect(lines).toEqual(['[dsh] Fetching office...'])
  })

  it('waits for all selected font files before reporting a total', () => {
    const samples: Array<ComponentDownload | null> = []
    const tracker = new DownloadProgressTracker('[ffmpeg]', 'Fonts', {
      log: () => {},
      report: event => samples.push(event.progress),
    })
    tracker.start()
    tracker.expectRemaining(2)
    tracker.addTotal(100)
    tracker.addLoaded(100)
    tracker.addTotal(200)
    tracker.addLoaded(200)
    tracker.finish()
    expect(samples).toEqual([{ loaded: 0 }, { loaded: 100 }, { loaded: 300, total: 300 }, null])
  })

  it('uses the published batch size before any response headers arrive', () => {
    const samples: Array<[number, number | undefined]> = []
    const lines: string[] = []
    const tracker = new DownloadProgressTracker('[dsh]', 'office', {
      log: line => lines.push(line),
      report: ({ progress }) => { if (progress) samples.push([progress.loaded, progress.total]) },
    }, {
      expectedBytes: 400,
      intervalMs: 0,
    })
    tracker.start()
    tracker.addTotal(null)
    tracker.addLoaded(100)
    expect(lines.at(-1)).toContain('100 B / 400 B (25%)')
    tracker.addTotal(300)
    tracker.addLoaded(300)
    expect(samples).toEqual([[0, 400], [100, 400], [400, 400]])
  })

  it('streams Response bodies through readResponseBytes and omits percentage when Content-Length is absent', async () => {
    const lines: string[] = []
    const tracker = new DownloadProgressTracker('[ffmpeg]', 'FFmpeg runtime', { log: m => lines.push(m) }, {
      expectedResponses: 1,
      intervalMs: 0,
    })
    tracker.start()

    const payload = new Uint8Array(8192).fill(7)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.subarray(0, 4096))
        controller.enqueue(payload.subarray(4096))
        controller.close()
      },
    })
    const res = new Response(stream)
    const bytes = await readResponseBytes(res, tracker)
    expect(bytes.byteLength).toBe(8192)
    expect(lines).toEqual([
      '[ffmpeg] Fetching FFmpeg runtime...',
      '[ffmpeg] Fetching FFmpeg runtime: 4 KB',
      '[ffmpeg] Fetching FFmpeg runtime: 8 KB',
    ])
  })

  it('serializes concurrent stderr progress writes without locking errors', async () => {
    const chunks: string[] = []
    const decoder = new TextDecoder()
    const stream = new WritableStream<Uint8Array | string>({
      async write(chunk) {
        await new Promise(resolve => setTimeout(resolve, 5))
        chunks.push(typeof chunk === 'string' ? chunk : decoder.decode(chunk))
      },
    })
    const writer = createStderrProgressWriter(stream)
    writer.write('[ffmpeg] Fetching FFmpeg runtime...')
    writer.write('[ffmpeg] Initializing FFmpeg runtime (31.0 MB)...\n')
    await writer.flush()
    expect(chunks.join('')).toBe(
      '[ffmpeg] Fetching FFmpeg runtime...\n[ffmpeg] Initializing FFmpeg runtime (31.0 MB)...\n',
    )
  })

  it('streams HTTP fetch progress from the ephemeral FFmpeg worker on cold load and stays silent when warm', async () => {
    const wasmBytes = readFileSync(fileURLToPath(import.meta.resolve('@ffmpeg/core/wasm')))
    const coreJsUrl = pathToFileURL(fileURLToPath(import.meta.resolve('@ffmpeg/core'))).href

    const server = createServer((req, res) => {
      if (req.url === '/ffmpeg-core.wasm') {
        res.writeHead(200, {
          'content-type': 'application/wasm',
          'content-length': String(wasmBytes.byteLength),
        })
        res.end(wasmBytes)
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test HTTP server')
    const wasmUrl = `http://127.0.0.1:${String(addr.port)}/ffmpeg-core.wasm`

    const samples: Array<ComponentDownload | null> = []
    setVmAssetReporter(event => {
      if (event.event === 'vm-component') samples.push(event.progress)
    })
    try {
      await terminateFfmpegWorker()
      const coldLines: string[] = []
      const cold = await runFfmpegWorker(
        {
          tool: 'ffprobe',
          args: ['-version'],
          cwd: '/',
          stdin: new Uint8Array(0),
          dirs: ['/'],
          files: [],
          coreJsUrl,
          wasmUrl,
        },
        { onProgress: m => coldLines.push(m) },
      )
      expect(cold.exitCode).toBe(0)
      expect(samples[0]).toEqual({ loaded: 0 })
      expect(samples.at(-2)).toEqual({ loaded: wasmBytes.byteLength, total: wasmBytes.byteLength })
      expect(samples.at(-1)).toBeNull()
      samples.length = 0
      expect(coldLines[0]).toBe('[ffmpeg] Fetching FFmpeg runtime...')
      expect(coldLines.at(-1)).toMatch(/^\[ffmpeg\] Initializing FFmpeg runtime \(\d+\.\d+ MB\)\.\.\.$/)

      // Warm invocation in the same sub-Worker must not emit fetch progress again.
      const warmLines: string[] = []
      const warm = await runFfmpegWorker(
        {
          tool: 'ffprobe',
          args: ['-version'],
          cwd: '/',
          stdin: new Uint8Array(0),
          dirs: ['/'],
          files: [],
          coreJsUrl,
          wasmUrl,
        },
        { onProgress: m => warmLines.push(m) },
      )
      expect(warm.exitCode).toBe(0)
      expect(warmLines).toEqual([])
      expect(samples).toEqual([])
    } finally {
      setVmAssetReporter(() => {})
      await terminateFfmpegWorker()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
