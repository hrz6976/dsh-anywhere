/**
 * Vitest unit & VM integration tests for the modular Ephemeral WASM `ffmpeg` / `ffprobe` bridge:
 * - Guest CLI `ffmpeg` & `ffprobe` via `createFfmpegCommands()` (`kwcmd` vsock port 1020)
 * - Verifies `ffprobe` returns exit code `0` (not `-1` as in upstream `@ffmpeg/core` `bind.js`)
 * - Multi-file pattern outputs (`frames/f_%02d.png`), binary pipe `stdin`/`stdout` (`pipe:0` / `pipe:1`)
 * - `bwrap` & `assertWritableGuestPath` read-only / attachment protection (`EROFS`)
 * - Cancellation (`AbortSignal`) and idle Worker termination (`0 B` retained WASM linear memory)
 */
import { resolveFonts } from '../../src/worker/vm/runtime-fonts.ts'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { WorkerKernel } from 'unkernel/web'
import type { DistroManifest } from '../../src/shared/protocol.ts'
import {
  createFfmpegCommands,
  isFfmpegWorkerAlive,
  runFfmpegWorker,
  terminateFfmpegWorker,
} from '../../src/worker/modules/ffmpeg/index.ts'
import { shareVmWorkspace } from './shared-vm-fixture.ts'

const ROOT = resolve(import.meta.dirname, '../..')
const CORE_JS_URL = pathToFileURL(fileURLToPath(import.meta.resolve('@ffmpeg/core'))).href
const WASM_URL = pathToFileURL(fileURLToPath(import.meta.resolve('@ffmpeg/core/wasm'))).href

describe('Modular Ephemeral WASM FFmpeg & FFprobe bridge', () => {
  let vm: { exec: WorkerKernel['exec']; stop: () => Promise<void> }
  let shared: Awaited<ReturnType<typeof shareVmWorkspace>>

  beforeAll(async () => {
    const { createKernel } = await import('unkernel/node')
    const manifest = JSON.parse(readFileSync(join(ROOT, 'dist/vm/distro-manifest.json'), 'utf8')) as DistroManifest
    const corePath = resolve(join(ROOT, 'dist'), manifest.core)
    const wasmModule = await WebAssembly.compile(readFileSync(resolve(ROOT, 'dist/dsh-browser', manifest.kernel)))
    shared = await shareVmWorkspace()
    const kernel = await createKernel({
      mounts: shared.mounts,
      kernel: wasmModule,
      cpus: 1,
      memoryMiB: 512,
      distro: corePath,
      commands: createFfmpegCommands({
        fs: shared.fs,
        dropCaches: async () => {
          await kernel.exec('sh', ['-ec', 'echo 3 > /proc/sys/vm/drop_caches'], { user: 'root' })
        },
        getWasmUrls: () => ({ coreJsUrl: CORE_JS_URL, wasmUrl: WASM_URL, fonts: resolveFonts(manifest.fonts, name => pathToFileURL(join(ROOT, 'dist', name)).href) }),
      }),
      log: () => {},
      onOutput: () => {},
    })
    await shared.mountTmp(kernel)
    vm = kernel as unknown as typeof vm
  })

  afterAll(async () => {
    await terminateFfmpegWorker()
    await vm?.stop()
    await shared?.close()
  })

  it('runs ffmpeg synthesis, ffprobe JSON inspection (exit 0), pattern frames, and binary pipes inside bwrap', async () => {
    // 1. Synthesize a 1-second MP4 with H.264 video + AAC audio inside bwrap
    const synth = await vm.exec(
      'bwrap',
      [
        '--ro-bind', '/', '/',
        '--dev', '/dev',
        '--proc', '/proc',
        '--bind', '/tmp', '/tmp',
        '--bind', '/workspaces/default', '/workspaces/default',
        '--ro-bind', '/root/.dsh/attachments', '/root/.dsh/attachments',
        '--setenv', 'DSH_SANDBOX_MODE', 'workspace-write',
        '--',
        'ffmpeg', '-y',
        '-f', 'lavfi', '-i', 'testsrc=duration=1:size=96x64:rate=4',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-shortest',
        '/workspaces/default/sample.mp4',
      ],
      { user: 'root', cwd: '/workspaces/default' },
    )
    expect(synth.exitCode, synth.stderr).toBe(0)

    // 2. Probe with `ffprobe` — must exit 0 (not -1!) and output valid JSON on stdout
    const probe = await vm.exec(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration:stream=codec_name', '-of', 'json', 'sample.mp4'],
      { user: 'root', cwd: '/workspaces/default' },
    )
    expect(probe.exitCode, probe.stderr).toBe(0)
    const parsed = JSON.parse(probe.stdout) as {
      streams: Array<{ codec_name: string }>
      format: { duration: string }
    }
    expect(parsed.streams.map(s => s.codec_name).sort()).toEqual(['aac', 'h264'])
    expect(Number(parsed.format.duration)).toBeGreaterThan(0.8)

    // 3. Multi-file pattern extraction into a guest subdirectory (`frames/f_%02d.png`)
    const frames = await vm.exec(
      'sh',
      ['-ec', 'mkdir -p /workspaces/default/frames && ffmpeg -y -i /workspaces/default/sample.mp4 -vf fps=2 /workspaces/default/frames/f_%02d.png && ls /workspaces/default/frames'],
      { user: 'root', cwd: '/workspaces/default' },
    )
    expect(frames.exitCode, frames.stderr).toBe(0)
    expect(frames.stdout).toContain('f_01.png')
    expect(frames.stdout).toContain('f_02.png')
    const pngStat = (await shared.fs.readFile('/workspaces/default/frames/f_01.png') as Uint8Array).subarray(0, 8)
    expect(Array.from(pngStat)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

    // 4. Lossless binary stdin (`pipe:0`) and binary stdout (`pipe:1`) without UTF-8 corruption
    const piped = await vm.exec(
      'sh',
      [
        '-ec',
        'cat /workspaces/default/sample.mp4 | ffmpeg -i pipe:0 -vn -acodec pcm_s16le -ar 8000 -ac 1 -f wav pipe:1 > /workspaces/default/piped.wav && ffprobe -v error -show_entries stream=codec_name -of default=nw=1:nk=1 /workspaces/default/piped.wav',
      ],
      { user: 'root', cwd: '/workspaces/default' },
    )
    expect(piped.exitCode, piped.stderr).toBe(0)
    expect(piped.stdout.trim()).toBe('pcm_s16le')
  })

  it('honors -n and -y without reading the existing output', async () => {
    const opts = { user: 'root', cwd: '/workspaces/default' }
    await vm.exec('sh', ['-ec', 'echo original > /workspaces/default/overwrite.wav'], opts)
    const read = vi.spyOn(shared.fs, 'readFile')
    const args = ['-f', 'lavfi', '-i', 'sine=duration=0.1', 'overwrite.wav']
    try {
      const refused = await vm.exec('/usr/bin/ffmpeg', ['-n', ...args], opts)
      expect(refused.exitCode).not.toBe(0)
      expect((await vm.exec('cat', ['overwrite.wav'], opts)).stdout.trim()).toBe('original')
      const overwrite = await vm.exec('/bin/ffmpeg', ['-y', ...args], opts)
      expect(overwrite.exitCode, overwrite.stderr).toBe(0)
      expect(read.mock.calls.map(([path]) => path)).not.toContain('/workspaces/default/overwrite.wav')
      expect((await vm.exec('/usr/local/bin/ffprobe', ['-v', 'error', 'overwrite.wav'], opts)).exitCode).toBe(0)
    } finally {
      read.mockRestore()
    }
  })

  it('enforces sandbox writable-root rules and rejects read-only / attachment writes', async () => {
    const etcWrite = await vm.exec(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.1', '/etc/pwn.wav'],
      { user: 'root', cwd: '/workspaces/default' },
    )
    expect(etcWrite.exitCode).not.toBe(0)
    expect(etcWrite.stderr).toBe('ffmpeg: /etc/pwn.wav is not on a shared path; copy it under /workspaces/ first\n')

    const attWrite = await vm.exec(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.1', '/root/.dsh/attachments/pwn.wav'],
      { user: 'root', cwd: '/workspaces/default', env: { DSH_SANDBOX_ROOTS: '/workspaces/default' } },
    )
    expect(attWrite.exitCode).not.toBe(0)
    expect(attWrite.stderr).toContain('EROFS')

    const roSandbox = await vm.exec(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.1', '/workspaces/default/nope.wav'],
      { user: 'root', cwd: '/workspaces/default', env: { DSH_SANDBOX_MODE: 'read-only' } },
    )
    expect(roSandbox.exitCode).not.toBe(0)
    expect(roSandbox.stderr).toContain('EROFS')
  })

  it('stages subtitle files and loads on-demand fonts for subtitles and drawtext', async () => {
    await shared.fs.writeFile(
      '/workspaces/default/sub.srt',
      new TextEncoder().encode('1\n00:00:00,000 --> 00:00:01,000\n你好 Hello\n'),
    )
    const subRes = await vm.exec(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'color=c=black:s=320x120:d=0.5:r=5', '-vf', 'subtitles=sub.srt', '-frames:v', '1', 'sub.ppm'],
      { user: 'root', cwd: '/workspaces/default' },
    )
    expect(subRes.exitCode, subRes.stderr).toBe(0)
    const subPpm = await shared.fs.readFile('/workspaces/default/sub.ppm') as Uint8Array
    expect(subPpm.slice(15).filter(b => b > 10).length).toBeGreaterThan(100)

    const dtRes = await vm.exec(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'color=c=black:s=160x80:d=0.2:r=5', '-vf', 'drawtext=text=Hello:fontcolor=white:fontsize=24:x=10:y=20', '-frames:v', '1', 'dt.ppm'],
      { user: 'root', cwd: '/workspaces/default' },
    )
    expect(dtRes.exitCode, dtRes.stderr).toBe(0)
    const dtPpm = await shared.fs.readFile('/workspaces/default/dt.ppm') as Uint8Array
    expect(dtPpm.slice(15).filter(b => b > 10).length).toBeGreaterThan(100)
  }, 60_000)

  it('auto-terminates the Worker after idleMs and terminates immediately on AbortSignal', async () => {
    const res = await runFfmpegWorker(
      {
        tool: 'ffmpeg',
        args: ['-version'],
        cwd: '/',
        stdin: new Uint8Array(0),
        dirs: ['/'],
        files: [],
        coreJsUrl: CORE_JS_URL,
        wasmUrl: WASM_URL,
      },
      { idleMs: 120 },
    )
    expect(res.exitCode).toBe(0)
    expect(new TextDecoder().decode(res.stdout)).toContain('ffmpeg version')
    expect(isFfmpegWorkerAlive()).toBe(true)

    await new Promise(r => setTimeout(r, 220))
    expect(isFfmpegWorkerAlive()).toBe(false)

    // Mid-encode cancellation via AbortSignal
    const ac = new AbortController()
    const longTask = runFfmpegWorker(
      {
        tool: 'ffmpeg',
        args: ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=60:size=640x480:rate=30', '-c:v', 'libx264', '/tmp/long.mp4'],
        cwd: '/tmp',
        stdin: new Uint8Array(0),
        dirs: ['/tmp'],
        files: [],
        coreJsUrl: CORE_JS_URL,
        wasmUrl: WASM_URL,
      },
      { signal: ac.signal, idleMs: 5_000 },
    )
    setTimeout(() => ac.abort(new Error('cancelled-by-test')), 80)
    await expect(longTask).rejects.toThrow(/cancelled-by-test/)
    expect(isFfmpegWorkerAlive()).toBe(false)
  })
})

