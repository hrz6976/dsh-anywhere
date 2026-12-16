import { afterEach, expect, it, vi } from 'vitest'
import { createWasmerMemory } from '../../src/worker/modules/edge/memory.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it.each([
  ['Mozilla/5.0 (iPhone; CPU iPhone OS 27)', 384],
  ['Mozilla/5.0 (Linux; Android 14)', 384],
  ['Mozilla/5.0 (Macintosh; Intel Mac OS X)', 768],
] as const)('bounds shared memory on %s', (userAgent, mib) => {
  vi.stubGlobal('navigator', { userAgent })
  const memory = vi.spyOn(WebAssembly, 'Memory')
  createWasmerMemory()
  expect(memory).toHaveBeenCalledWith({ initial: 25, maximum: mib * 16, shared: true })
})
