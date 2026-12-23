import { expect, it, vi } from 'vitest'
import { buildBinaryOnnxModel } from '../onnx-fixture.ts'

it('runs inference with the Asyncify runtime when the exnref probe fails', async () => {
  const probe = vi.spyOn(WebAssembly, 'validate').mockReturnValue(false)
  try {
    const { onnxVariant } = await import('../../src/worker/modules/onnx/variant.ts')
    expect(onnxVariant).toBe('asyncify')
  } finally {
    probe.mockRestore()
  }
  const { runOnnxInWorker } = await import('../../src/worker/modules/onnx/runner.ts')
  const tensor = { type: 'float32', dims: [1, 3], data: [1, 2, 3] }
  const result = await runOnnxInWorker({
    op: 'run', provider: 'wasm', model: { key: 'add', bytes: buildBinaryOnnxModel() },
    wasmUrl: import.meta.resolve('onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm'),
    inputFormat: 'json', outputFormat: 'json',
    inputBytes: new TextEncoder().encode(JSON.stringify({ X: tensor, Y: tensor })),
  })
  expect(result.ok, result.error).toBe(true)
  expect(JSON.parse(new TextDecoder().decode(result.outputBytes)).Z.data).toEqual([2, 4, 6])
})
