import { afterEach, expect, it, vi } from 'vitest'
import { prepareVmAssets } from '../../src/worker/vm/boot.ts'
import { loadVmAsset } from '../../src/worker/vm/assets.ts'

vi.mock('../../src/worker/vm/fetch-asset.ts', () => ({
  fetchAsset: async () => Response.json({ kernel: 'kernel.wasm', core: 'alpine.erofs' }),
}))
vi.mock('../../src/worker/vm/assets.ts', () => ({
  loadVmAsset: vi.fn(async () => new Blob(['asset'])),
}))

afterEach(() => {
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
