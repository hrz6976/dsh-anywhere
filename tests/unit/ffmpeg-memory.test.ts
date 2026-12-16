import { afterEach, expect, it, vi } from 'vitest'
import { runFfmpegInMemory } from '../../src/worker/modules/ffmpeg/runner.ts'
import { buildFfmpegCommands } from '../../src/worker/modules/ffmpeg/commands.ts'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('selects distinct drawtext faces across filters and keeps explicit font files', async () => {
  const runWorker = vi.fn(async () => ({ stdout: new Uint8Array(), stderr: new Uint8Array(), outputs: [], exitCode: 0 }))
  const { ffmpeg } = buildFfmpegCommands({
    fs: { stat: async () => undefined } as never,
    dropCaches: async () => {},
    getWasmUrls: () => ({ wasmUrl: '', coreJsUrl: '', fonts: { base: { url: '', sha256: '' }, faces: [] } }),
    runWorker,
  })
  await ffmpeg({
    cwd: '/workspaces/default', isTTY: {}, stderr: new WritableStream(), stdout: new WritableStream(),
    args: ['-vf', 'drawtext=text=Hi,drawtext=text=你好,drawtext=text=Hi,drawtext=fontfile=custom.ttf'],
  } as never)
  expect(runWorker).toHaveBeenCalledWith(expect.objectContaining({
    neededFonts: ['LiberationSans-Regular.ttf', 'NotoSansSC-Regular.otf'],
  }), expect.anything())
})

it('streams a generic MIME response and frees unchanged inputs before reading output', async () => {
  const compile = vi.spyOn(WebAssembly, 'compileStreaming')
  vi.stubGlobal('fetch', async () => new Response(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)))
  vi.stubGlobal('self', globalThis)
  const events: string[] = []
  let write!: (byte: number) => void
  const core = {
    FS: {
      init(_: unknown, stdout: typeof write) { write = stdout },
      mkdirTree() {}, chdir() {}, writeFile() {}, utime() {},
      readdir: () => ['out', 'changed'],
      isFile: () => true, isLink: () => false, isDir: () => false,
      lstat: (path: string) => ({ mode: 0, mtime: new Date(path === '/in' ? 1 : 2) }),
      unlink(path: string) { events.push('unlink ' + path) },
      readFile(path: string) { events.push('read ' + path); return new Uint8Array() },
    },
    reset() {}, stringsToPtr() { return 0 },
    _ffmpeg() {
      for (let i = 0; i < 150_001; i++) write(i)
      return 0
    },
  }
  vi.stubGlobal('createFFmpegCore', ({ preRun }: { preRun: Array<(mod: typeof core) => void> }) => {
    preRun[0](core)
    return core
  })
  const res = await runFfmpegInMemory({
    tool: 'ffmpeg', coreJsUrl: 'data:text/javascript,export{}', wasmUrl: 'https://example.test/core',
    cwd: '/', dirs: [], stdin: new Uint8Array(), args: [],
    files: ['/in', '/changed'].map(path => ({ path, data: Uint8Array.of(1) })),
  })
  expect(compile).toHaveBeenCalledOnce()
  expect(events).toEqual(['unlink /in', 'read /out', 'read /changed'])
  expect(res.stdout.length).toBe(150_001)
  expect(res.stdout.every((b, i) => b === (i & 255))).toBe(true)
})
