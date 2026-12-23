import { afterEach, expect, it, vi } from 'vitest'
import { execInVm, getLinuxLauncher, getVmStatus, prepareVmAssets, setVmImage, setVmStore, stopLinuxVm } from '../../src/worker/vm/boot.ts'
import { runOfficeWorker } from '../../src/worker/modules/office/index.ts'
import { runFfmpegWorker } from '../../src/worker/modules/ffmpeg/index.ts'
import { loadVmAsset } from '../../src/worker/vm/assets.ts'

let ios = false
const closeEdge = vi.hoisted(() => vi.fn())
vi.mock('../../src/shared/protocol.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/shared/protocol.ts')>(),
  get IOS_APP() { return ios },
}))
vi.mock('../../src/worker/modules/edge/index.ts', () => ({ closeIdleEdge: closeEdge }))
vi.mock('../../src/worker/vm/ephemeral-worker.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/worker/vm/ephemeral-worker.ts')>(),
  createEphemeralWorkerPool: () => ({ run: vi.fn(), terminate: vi.fn() }),
}))

vi.mock('../../src/worker/vm/fetch-asset.ts', () => ({
  fetchAsset: async (url: string) => Response.json(url.endsWith('index.json') ? {} : {
    kernel: 'kernel.wasm', core: 'alpine.erofs', index: 'index.json',
    ffmpeg: { coreJs: 'core.js', wasm: 'ffmpeg.wasm' },
    onnx: { jspi: { wasm: 'onnx.jspi.wasm', bytes: 1 }, asyncify: { wasm: 'onnx.asyncify.wasm', bytes: 2 } },
    libreoffice: { wasm: 'office.wasm', loader: 'loader', data: 'data', metadata: 'metadata' },
  }),
}))
vi.mock('../../src/worker/vm/assets.ts', () => ({
  reportAsset: vi.fn(),
  loadVmAsset: vi.fn(async () => new Blob(['asset'])),
}))

afterEach(async () => {
  await stopLinuxVm()
  ios = false
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('shares in-flight VM downloads but releases completed kernel and Alpine blobs', async () => {
  vi.stubGlobal('self', { location: new URL('https://example.test/worker.js') })
  const first = prepareVmAssets()
  expect(prepareVmAssets()).toBe(first)
  await first
  expect(loadVmAsset).toHaveBeenCalledTimes(2)
  await prepareVmAssets()
  expect(loadVmAsset).toHaveBeenCalledTimes(4)
})

const kernelFactory = vi.hoisted(() => vi.fn())
vi.mock('#unkernel/core/create-kernel.ts', () => ({ createKernelOn: kernelFactory }))
vi.mock('unkernel/web', async importOriginal => ({
  ...await importOriginal<typeof import('unkernel/web')>(),
  checkSupport: async () => ({ ok: true }),
  opfsAvailable: async () => true,
}))

function mockVm() {
  vi.useFakeTimers()
  vi.stubGlobal('self', { location: new URL('https://example.test/worker.js') })
  setVmStore({ promises: {}, hostRevision: 0 } as never)
  setVmImage({} as never)
  const exit = Promise.withResolvers<void>()
  const command = Promise.withResolvers<void>()
  const kernel = {
    mount: vi.fn(), sync: vi.fn(async () => true),
    exited: exit.promise, stop: vi.fn(() => { exit.resolve(); return exit.promise }),
    exec: vi.fn(async () => ({ exitCode: 0, stdout: '/proc/1 /proc/3', stderr: '', signal: null })),
    spawn: vi.fn(async () => ({ ended: command.promise })),
  }
  kernelFactory.mockResolvedValue(kernel)
  return { kernel, command }
}

it('keeps a live terminal and background jobs, retries failed sync, and stops after ten idle minutes', async () => {
  const { kernel, command } = mockVm()
  const launcher = await getLinuxLauncher()
  await launcher.spawnTerminal('sh', [], { pty: true })
  await vi.advanceTimersByTimeAsync(600_000)
  expect(kernel.stop).not.toHaveBeenCalled()
  command.resolve()
  await vi.advanceTimersByTimeAsync(599_999)
  expect(kernel.stop).not.toHaveBeenCalled()
  kernel.exec.mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: '', signal: null })
  await vi.advanceTimersByTimeAsync(1)
  expect(kernel.sync).not.toHaveBeenCalled()
  kernel.sync.mockResolvedValueOnce(false)
  await vi.advanceTimersByTimeAsync(600_000)
  expect(kernel.stop).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(600_000)
  expect(kernel.stop).toHaveBeenCalledOnce()
  expect((await getVmStatus()).running).toBe(false)
})

it('guards pending exec, spawn failures and new work during an idle flush', async () => {
  const { kernel, command } = mockVm()
  await execInVm('true')
  kernel.exec.mockImplementationOnce(async () => {
    await command.promise
    return { exitCode: 0, stdout: '', stderr: '', signal: null }
  })
  const running = execInVm('sleep', ['1000'])
  await vi.advanceTimersByTimeAsync(600_000)
  expect(kernel.stop).not.toHaveBeenCalled()
  command.resolve()
  await running
  kernel.spawn.mockRejectedValueOnce(Error('spawn failed'))
  const launcher = await getLinuxLauncher()
  await expect(launcher.spawn('missing', [], { pty: false })).rejects.toThrow('spawn failed')
  const sync = Promise.withResolvers<boolean>()
  kernel.sync.mockReturnValueOnce(sync.promise)
  await vi.advanceTimersByTimeAsync(600_000)
  expect(kernel.sync).toHaveBeenCalledOnce()
  const next = execInVm('true')
  sync.resolve(true)
  await next
  expect(kernel.stop).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(600_000)
  expect(kernel.stop).toHaveBeenCalledOnce()
})

it('reclaims idle iOS runtimes before heavy work without stopping a caller inside Linux', async () => {
  ios = true
  const { kernel, command } = mockVm()
  const launcher = await getLinuxLauncher()
  await launcher.spawn('ffmpeg', [], { pty: false })
  await runFfmpegWorker({
    tool: 'ffmpeg', args: [], cwd: '/', files: [], dirs: [], stdin: new Uint8Array(), coreJsUrl: '', wasmUrl: '',
  })
  expect(closeEdge).toHaveBeenCalledOnce()
  expect(kernel.stop).not.toHaveBeenCalled()
  command.resolve()
  await vi.advanceTimersByTimeAsync(0)
  await runOfficeWorker({ op: 'discover', source: null })
  expect(kernel.stop).not.toHaveBeenCalled()
  await runOfficeWorker({
    op: 'convert', source: null, extension: 'docx', format: 'pdf', bytes: new Uint8Array(), recalculate: false,
  })
  expect(closeEdge).toHaveBeenCalledTimes(2)
  expect(kernel.stop).toHaveBeenCalledOnce()
})
