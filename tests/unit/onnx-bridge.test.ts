/**
 * Vitest unit & VM integration tests for the modular Ephemeral ONNX Runtime Web bridge:
 * - `.npy` / `.npz` & JSON tensor codecs (`float32`, `int64`, `uint8`, `bool`, 0-D scalars)
 * - Guest CLI `onnx-run info|inspect|run` via `createOnnxCommands()` (`kwcmd` vsock port 1020)
 * - Shared-path sandbox enforcement (`OutsideSharedPathError`)
 * - Idle Worker termination (`terminateOnnxWorker`)
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { WorkerKernel } from 'unkernel/web'
import type { DistroManifest } from '../../src/shared/protocol.ts'
import {
  createOnnxCommands,
  isOnnxWorkerAlive,
  onnxGuestInit,
  terminateOnnxWorker,
} from '../../src/worker/modules/onnx/index.ts'
import { packageCommands, packageLaunchers } from '../../src/worker/vm/package-install.ts'
import {
  decodeNpz,
  decodeNpy,
  encodeNpz,
  encodeNpy,
  tensorFromJsonValue,
  tensorToJsonValue,
} from '../../src/worker/modules/onnx/npy.ts'
import { manifest as pyManifest, servePythonPackages } from './python-fixture.ts'
import { shareVmWorkspace } from './shared-vm-fixture.ts'

const ROOT = resolve(import.meta.dirname, '../..')
const WASM_URL = pathToFileURL(
  fileURLToPath(import.meta.resolve('onnxruntime-web/ort-wasm-simd-threaded.jspi.wasm')),
).href

// Minimal protobuf wire encoder to synthesize a valid ONNX `Op(X, Y) -> Z` model (opset 13, [1, 3]).
function varint(n: number): number[] {
  const out: number[] = []
  let v = n >>> 0
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
  return out
}
const pbVarint = (field: number, v: number): number[] => [...varint((field << 3) | 0), ...varint(v)]
const pbBytes = (field: number, bytes: number[] | Uint8Array): number[] => [
  ...varint((field << 3) | 2),
  ...varint(bytes.length),
  ...bytes,
]
const pbStr = (field: number, s: string): number[] => pbBytes(field, [...new TextEncoder().encode(s)])

function buildValueInfo(name: string, dims: readonly number[], elemType: number): number[] {
  const shape = dims.flatMap(d => pbBytes(1, pbVarint(1, d))) // TensorShapeProto.dim[].dim_value
  const tensorType = [...pbVarint(1, elemType), ...pbBytes(2, shape)] // elem_type (FLOAT=1, FLOAT16=10), shape
  const typeProto = pbBytes(1, tensorType) // tensor_type
  return [...pbStr(1, name), ...pbBytes(2, typeProto)]
}

function buildBinaryOnnxModel(op: 'Add' | 'Sub' = 'Add', elemType = 1): Uint8Array {
  // NodeProto: input=["X","Y"], output=["Z"], op_type=op
  const node = [...pbStr(1, 'X'), ...pbStr(1, 'Y'), ...pbStr(2, 'Z'), ...pbStr(4, op)]
  // GraphProto: node=[node], name="add_graph", input=[X, Y], output=[Z]
  const graph = [
    ...pbBytes(1, node),
    ...pbStr(2, 'add_graph'),
    ...pbBytes(11, buildValueInfo('X', [1, 3], elemType)),
    ...pbBytes(11, buildValueInfo('Y', [1, 3], elemType)),
    ...pbBytes(12, buildValueInfo('Z', [1, 3], elemType)),
  ]
  // OperatorSetIdProto: domain="", version=13
  const opset = [...pbStr(1, ''), ...pbVarint(2, 13)]
  // ModelProto: ir_version=8, graph, opset_import
  return new Uint8Array([...pbVarint(1, 8), ...pbBytes(7, graph), ...pbBytes(8, opset)])
}

describe('NPY / NPZ & JSON tensor codecs', () => {
  it('round-trips multi-dtype tensors through .npy and .npz', () => {
    const tensors = {
      f: { type: 'float32' as const, dims: [2, 2], data: new Float32Array([1.5, -2, 3.25, 0]) },
      i64: { type: 'int64' as const, dims: [2], data: new BigInt64Array([10n, -42n]) },
      u8: { type: 'uint8' as const, dims: [3], data: new Uint8Array([0, 128, 255]) },
      flag: { type: 'bool' as const, dims: [], data: new Uint8Array([1]) },
    }
    const single = decodeNpy(encodeNpy(tensors.f))
    expect(single.type).toBe('float32')
    expect(single.dims).toEqual([2, 2])
    expect([...single.data]).toEqual([1.5, -2, 3.25, 0])

    const roundTripped = decodeNpz(encodeNpz(tensors))
    expect(Object.keys(roundTripped).sort()).toEqual(['f', 'flag', 'i64', 'u8'])
    expect([...(roundTripped.i64!.data as BigInt64Array)]).toEqual([10n, -42n])
    expect(roundTripped.flag!.dims).toEqual([])
    expect([...roundTripped.flag!.data]).toEqual([1])
  })

  it('parses structured JSON tensors', () => {
    const t = tensorFromJsonValue('x', { type: 'int64', dims: [1, 3], data: [1, '2', 3] })
    expect(t.dims).toEqual([1, 3])
    expect([...(t.data as BigInt64Array)]).toEqual([1n, 2n, 3n])
    expect(tensorToJsonValue(t)).toEqual({ type: 'int64', dims: [1, 3], data: ['1', '2', '3'] })
    expect(() => tensorFromJsonValue('x', [[1, 2, 3]])).toThrow('expected { type, dims, data }')
  })
})

describe('Modular Ephemeral ONNX Runtime Web bridge', () => {
  let vm: { exec: WorkerKernel['exec']; stop: () => Promise<void> }
  let shared: Awaited<ReturnType<typeof shareVmWorkspace>>
  let pyServer: Awaited<ReturnType<typeof servePythonPackages>>
  const modelReads: string[] = []

  beforeAll(async () => {
    const { createKernel } = await import('unkernel/node')
    const manifest = JSON.parse(readFileSync(join(ROOT, 'dist/vm/distro-manifest.json'), 'utf8')) as DistroManifest
    const corePath = resolve(join(ROOT, 'dist'), manifest.core)
    const wasmModule = await WebAssembly.compile(readFileSync(resolve(ROOT, 'dist/dsh-browser', manifest.kernel)))
    shared = await shareVmWorkspace()
    pyServer = await servePythonPackages()
    let kernelRef!: WorkerKernel
    const kernel = await createKernel({
      mounts: shared.mounts,
      kernel: wasmModule,
      cpus: 1,
      memoryMiB: 512,
      distro: corePath,
      commands: {
        ...packageCommands(pyManifest.packages, pyServer.url, () => kernelRef),
        ...createOnnxCommands({
          fs: new Proxy(shared.fs, {
            get(target, prop, receiver) {
              const value = Reflect.get(target, prop, receiver) as unknown
              if (prop !== 'readFile' || typeof value !== 'function') return value
              return (path: string, ...rest: unknown[]) => {
                if (path.endsWith('.onnx')) modelReads.push(path)
                return (value as (...a: unknown[]) => unknown).apply(target, [path, ...rest])
              }
            },
          }),
          dropCaches: async () => {
            await kernel.exec('sh', ['-ec', 'echo 3 > /proc/sys/vm/drop_caches'], { user: 'root' })
          },
          getWasmUrl: () => WASM_URL,
        }),
      },
      log: () => {},
      onOutput: () => {},
    })
    kernelRef = kernel as unknown as WorkerKernel
    await shared.mountTmp(kernel)
    const init = await kernel.exec(
      'sh',
      ['-euc', `${packageLaunchers(pyManifest.packages)}\n${onnxGuestInit()}`],
      { user: 'root' },
    )
    if (init.exitCode !== 0) throw new Error(`VM init failed: ${init.stderr}`)
    vm = kernel as unknown as typeof vm
  })

  afterAll(async () => {
    await terminateOnnxWorker()
    await vm?.stop()
    await pyServer?.close()
    await shared?.close()
  })

  it('runs onnx-run info, inspect, JSON & NPZ inference, and enforces shared-path sandbox', async () => {
    const modelBytes = buildBinaryOnnxModel()
    await shared.fs.writeFile('/workspaces/default/add.onnx', modelBytes)

    // 1. --help & info
    const help = await vm.exec('onnx-run', ['--help'], { user: 'root' })
    expect(help.exitCode).toBe(0)
    expect(help.stdout).toContain('onnx-run run <model.onnx>')
    expect(help.stdout).toContain('import onnxruntime as ort')

    const info = await vm.exec('onnx-run', ['info', '--json'], { user: 'root' })
    expect(info.exitCode).toBe(0)
    const parsedInfo = JSON.parse(info.stdout) as { providers: string[]; version: string }
    expect(parsedInfo.providers).toContain('wasm')

    // 2. inspect
    const inspect = await vm.exec('onnx-run', ['inspect', '/workspaces/default/add.onnx', '--json'], { user: 'root' })
    expect(inspect.exitCode, inspect.stderr).toBe(0)
    const meta = JSON.parse(inspect.stdout) as { inputNames: string[]; outputNames: string[] }
    expect(meta.inputNames).toEqual(['X', 'Y'])
    expect(meta.outputNames).toEqual(['Z'])

    // 3. run with JSON stdin → stdout
    const jsonIn = JSON.stringify({
      X: { type: 'float32', dims: [1, 3], data: [1, 2, 3] },
      Y: { type: 'float32', dims: [1, 3], data: [10, 20, 30] },
    })
    const jsonRun = await vm.exec(
      'onnx-run',
      ['run', '/workspaces/default/add.onnx', '--in', '-'],
      { user: 'root', input: jsonIn },
    )
    expect(jsonRun.exitCode).toBe(0)
    const jsonOut = JSON.parse(jsonRun.stdout) as { Z: { dims: number[]; data: number[] } }
    expect(jsonOut.Z.dims).toEqual([1, 3])
    expect(jsonOut.Z.data).toEqual([11, 22, 33])

    // Only the first `inspect` read the model; later calls reused the Worker's session by key.
    expect(modelReads).toEqual(['/workspaces/default/add.onnx'])

    // 4. run with binary .npz → .npz
    const npzIn = encodeNpz({
      X: { type: 'float32', dims: [1, 3], data: new Float32Array([2, 4, 6]) },
      Y: { type: 'float32', dims: [1, 3], data: new Float32Array([0.5, 1.5, 2.5]) },
    })
    await shared.fs.writeFile('/workspaces/default/in.npz', npzIn)
    const npzRun = await vm.exec(
      'onnx-run',
      ['run', '/workspaces/default/add.onnx', '--in', '/workspaces/default/in.npz', '--out', '/workspaces/default/out.npz'],
      { user: 'root' },
    )
    expect(npzRun.exitCode).toBe(0)
    const npzOutBytes = await shared.fs.readFile('/workspaces/default/out.npz') as Uint8Array
    const npzOut = decodeNpz(npzOutBytes)
    expect(npzOut.Z?.dims).toEqual([1, 3])
    expect([...(npzOut.Z?.data as Float32Array)]).toEqual([2.5, 5.5, 8.5])

    // 4b. float16 round-trip (ORT returns `Float16Array` where the engine has it)
    await shared.fs.writeFile('/workspaces/default/add16.onnx', buildBinaryOnnxModel('Add', 10))
    await shared.fs.writeFile('/workspaces/default/in16.npz', encodeNpz({
      X: { type: 'float16', dims: [1, 3], data: new Uint16Array([0x3c00, 0x4000, 0x4200]) }, // 1, 2, 3
      Y: { type: 'float16', dims: [1, 3], data: new Uint16Array([0x3c00, 0x3c00, 0x3c00]) }, // 1, 1, 1
    }))
    const f16Run = await vm.exec(
      'onnx-run',
      ['run', '/workspaces/default/add16.onnx', '--in', '/workspaces/default/in16.npz', '--out', '/workspaces/default/out16.npz'],
      { user: 'root' },
    )
    expect(f16Run.exitCode, f16Run.stderr).toBe(0)
    const f16Out = decodeNpz(await shared.fs.readFile('/workspaces/default/out16.npz') as Uint8Array)
    expect(f16Out.Z?.type).toBe('float16')
    expect([...(f16Out.Z?.data as Uint16Array)]).toEqual([0x4000, 0x4200, 0x4400]) // 2, 3, 4

    // 4c. Rewriting the model at the same path invalidates the cached session; a cold Worker refetches the model
    await shared.fs.writeFile('/workspaces/default/add.onnx', buildBinaryOnnxModel('Sub'))
    const subRun = await vm.exec('onnx-run', ['run', '/workspaces/default/add.onnx', '--in', '-'], { user: 'root', input: jsonIn })
    expect(subRun.exitCode, subRun.stderr).toBe(0)
    expect((JSON.parse(subRun.stdout) as { Z: { data: number[] } }).Z.data).toEqual([-9, -18, -27])
    await terminateOnnxWorker()
    const coldRun = await vm.exec('onnx-run', ['run', '/workspaces/default/add.onnx', '--in', '-'], { user: 'root', input: jsonIn })
    expect(coldRun.exitCode, coldRun.stderr).toBe(0)
    expect((JSON.parse(coldRun.stdout) as { Z: { data: number[] } }).Z.data).toEqual([-9, -18, -27])
    await shared.fs.writeFile('/workspaces/default/add.onnx', modelBytes)

    // 5. Shared-path enforcement
    const outside = await vm.exec('onnx-run', ['inspect', '/etc/add.onnx'], { user: 'root' })
    expect(outside.exitCode).toBe(1)
    expect(outside.stderr).toContain('is not on a shared path')

    // 6. Python `import onnxruntime as ort` end-to-end (including staging a /tmp model)
    const pyRes = await vm.exec(
      'bash',
      [
        '-ec',
        `cp /workspaces/default/add.onnx /tmp/local-add.onnx && python3 -c '
import importlib.metadata as m, numpy as np, onnxruntime as ort
assert m.version("onnxruntime") == ort.__version__
assert "CPUExecutionProvider" in ort.get_available_providers()
sess = ort.InferenceSession("/tmp/local-add.onnx")
assert [i.name for i in sess.get_inputs()] == ["X", "Y"]
assert [o.name for o in sess.get_outputs()] == ["Z"]
(z,) = sess.run(None, {"X": np.array([[3, 4, 5]], dtype=np.float32), "Y": np.array([[7, 6, 5]], dtype=np.float32)})
assert z.tolist() == [[10.0, 10.0, 10.0]], z
print("PY_ORT_OK")
'`,
      ],
      { user: 'root', timeout: 60_000 },
    )
    expect(pyRes.exitCode, pyRes.stderr).toBe(0)
    expect(pyRes.stdout).toContain('PY_ORT_OK')

    // 7. Idle teardown releases the ephemeral Worker
    expect(isOnnxWorkerAlive()).toBe(true)
    await terminateOnnxWorker()
    expect(isOnnxWorkerAlive()).toBe(false)
  }, 60_000)
})

it('releases the ONNX bootstrap binary after initialization and reuses the runtime', async () => {
  const ort = await import('onnxruntime-web/jspi')
  const { runOnnxInWorker } = await import('../../src/worker/modules/onnx/runner.ts')
  const inspect = (key: string, bytes?: Uint8Array) => runOnnxInWorker({
    op: 'inspect', provider: 'wasm', wasmUrl: WASM_URL, model: { key, bytes },
  })
  expect(await inspect('add')).toMatchObject({ modelMissing: true })
  expect(ort.env.wasm.wasmBinary === undefined).toBe(true)
  expect(await inspect('add', buildBinaryOnnxModel())).toMatchObject({ ok: true })
  expect(ort.env.wasm.wasmBinary === undefined).toBe(true)
  expect(await inspect('add')).toMatchObject({ ok: true })
  expect(await inspect('sub', buildBinaryOnnxModel('Sub'))).toMatchObject({ ok: true })
})
