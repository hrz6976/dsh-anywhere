import { expect, it, vi } from 'vitest'

it('passes the iOS flag to workers that allocate memory or cache runtime assets', async () => {
  vi.stubEnv('DSH_IOS', '1')
  try {
    const { default: bundles } = await import('../../tsdown.config.ts')
    for (const name of ['worker', 'edge-worker', 'office-worker', 'ffmpeg-worker']) {
      const bundle = bundles.find(({ entry }) => typeof entry === 'object' && name in entry)
      expect(bundle?.define, name).toMatchObject({ __DSH_IOS__: 'true' })
    }
  } finally {
    vi.unstubAllEnvs()
  }
})
