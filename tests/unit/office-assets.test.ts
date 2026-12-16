import { VM_ASSET_CACHE } from '../../src/shared/protocol.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { dist, manifest } from './python-fixture.ts'

it('publishes independent Office assets instead of a monolithic runtime archive', () => {
  const { wasm, data, loader, metadata } = manifest.libreoffice
  const published = readFileSync(join(dist, '.assetsignore'), 'utf8').split('\n')
  expect(wasm).toMatch(/^libreoffice\.[a-f0-9]{16}\.wasm\.gz$/)
  for (const asset of [wasm, data, loader, metadata]) expect(published).toContain(asset)
  expect(published.some(key => /^libreoffice\..+\.tar\.gz$/.test(key))).toBe(false)
  expect(manifest.libreoffice.fontFaces).toHaveLength(34)
})

it('opens a cached runtime without fetching it again', async () => {
  const { runtimeAsset } = await import('../../src/worker/vm/runtime-asset.ts')
  const url = 'https://invalid.test/libreoffice.wasm.gz'
  const match = vi.fn(async () => new Response('cached'))
  const open = vi.fn(async () => ({ match }))
  vi.stubGlobal('caches', { open })
  try {
    expect(await (await runtimeAsset(url)).text()).toBe('cached')
    expect(open).toHaveBeenCalledWith(VM_ASSET_CACHE)
    expect(match).toHaveBeenCalledWith(url)
  } finally {
    vi.unstubAllGlobals()
  }
})
