import { afterEach, expect, it, vi } from 'vitest'
import { createTailscaleNode } from '../../plugins/tailscale/src/node.ts'

vi.mock('../../src/worker/tailscale/client.ts', () => ({
  createAttachedTailscalePort: () => ({}),
  attachToTailscaleWorker: () => ({
    onEvent() {}, start: vi.fn(), close: vi.fn(), flush: async () => {},
    logout: async () => ({ ok: true }), resetState: async () => ({ reset: true }),
  }),
}))

afterEach(() => { vi.unstubAllGlobals() })

it.each(['logout', 'reset'] as const)('releases Tailscale on %s and reconnects with a new worker', async action => {
  const terminate = vi.fn()
  vi.stubGlobal('Worker', class { terminate = terminate })
  const attach = vi.fn(async () => {})
  const node = createTailscaleNode(new URL('https://example.test/worker.js'), attach)
  await node.api.start()
  const first = node.client!
  const signal = node.signal
  if (action === 'logout') await node.api.logout()
  else await node.reset()
  expect(node.client).toBeUndefined()
  expect(terminate).toHaveBeenCalledOnce()
  expect(attach).toHaveBeenLastCalledWith(null)
  expect(signal.aborted).toBe(true)
  await node.api.start()
  expect(node.signal.aborted).toBe(false)
  expect(node.client).not.toBe(first)
  expect(attach).toHaveBeenCalledTimes(3)
  node.dispose()
  await expect(node.api.start()).rejects.toThrow()
})
