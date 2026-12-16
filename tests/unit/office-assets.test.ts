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
  expect(manifest.fonts.faces).toHaveLength(34)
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

it('discovers a cached Office engine while offline', async () => {
  const { runOfficeJob } = await import('../../src/worker/modules/office/runner.ts')
  const source = { ...manifest.libreoffice, fonts: manifest.fonts, wasm: 'https://invalid.test/libreoffice.wasm.gz' }
  const match = vi.fn(async () => new Response('cached'))
  vi.stubGlobal('caches', { open: async () => ({ match }) })
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
  try {
    expect(await runOfficeJob({ op: 'discover', source })).toMatchObject({ wasmAvailable: true })
    expect(match).toHaveBeenCalledWith(source.wasm)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('separates five CJK faces from the Western and symbol archive', () => {
  const { fonts } = manifest
  expect(fonts.base.url).toMatch(/^fonts-base\.[a-f0-9]{16}\.tar\.gz$/)
  expect(fonts.faces.filter(face => face.asset)).toHaveLength(5)
  expect(fonts.faces.filter(face => !face.asset)).toHaveLength(29)
})

it('reads only selected font assets and rejects a bad digest', async () => {
  const { readFonts, resolveFonts } = await import('../../src/worker/vm/runtime-fonts.ts')
  const { pathToFileURL } = await import('node:url')
  const source = resolveFonts(manifest.fonts, key => pathToFileURL(join(dist, key)).href)
  const missing = { url: 'file:///does-not-exist.gz', sha256: '' }
  const cjk = await readFonts({ ...source, base: missing }, face => face.name === 'LXGWWenKai-Regular.ttf')
  expect(cjk.map(face => face.name)).toEqual(['LXGWWenKai-Regular.ttf'])
  const latin = await readFonts({
    ...source, faces: source.faces.map(face => face.asset ? { ...face, asset: missing } : face),
  }, face => face.name === 'LiberationSans-Regular.ttf')
  expect(latin.map(face => face.name)).toEqual(['LiberationSans-Regular.ttf'])
  await expect(readFonts({ ...source, base: { ...source.base, sha256: 'bad' } },
    face => face.name === 'LiberationSans-Regular.ttf')).rejects.toThrow('checksum')
})
