import { afterEach, expect, it, vi } from 'vitest'

const load = () => import('../../plugins/browser-workspace/src/native.ts')
const postMessage = vi.fn(async (_action: string): Promise<unknown> => null)

function setup(ios = true) {
  vi.stubGlobal('__DSH_IOS__', ios)
  vi.stubGlobal('window', { webkit: { messageHandlers: { dshNative: { postMessage } } } })
  vi.stubGlobal('document', { visibilityState: 'visible' })
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: store.get.bind(store), setItem: store.set.bind(store) })
  return load()
}

afterEach(() => {
  vi.resetModules()
  vi.unstubAllGlobals()
  postMessage.mockClear()
})

it('ignores WebKit handlers in the web build and hides controls without a host', async () => {
  const web = await setup(false)
  expect(web.hasNative).toBe(false)
  await web.feedback('success')
  await expect(web.scanInstance()).rejects.toThrow('unavailable')
  expect(postMessage).not.toHaveBeenCalled()
  vi.resetModules()
  vi.stubGlobal('__DSH_IOS__', true)
  vi.stubGlobal('window', {})
  expect((await load()).hasNative).toBe(false)
})

it('persists the opt-out and skips feedback while the page is hidden', async () => {
  const native = await setup()
  expect(native.hasNative).toBe(true)
  await native.feedback('approval')
  native.setHaptics(false)
  vi.resetModules()
  const reloaded = await load()
  expect(reloaded.hapticsEnabled()).toBe(false)
  await reloaded.feedback('success')
  reloaded.setHaptics(true)
  vi.stubGlobal('document', { visibilityState: 'hidden' })
  await reloaded.feedback('error')
  expect(postMessage.mock.calls).toEqual([['approval'], ['selection']])
})

it('treats haptics as optional and keeps camera cancellation distinct from denial', async () => {
  const native = await setup()
  postMessage.mockRejectedValueOnce(new Error('unavailable'))
  await expect(native.feedback('success')).resolves.toBeUndefined()
  await expect(native.scanInstance()).resolves.toBeNull()
  postMessage.mockRejectedValueOnce(new Error('denied'))
  await expect(native.scanInstance()).rejects.toThrow('denied')
  expect(postMessage.mock.calls).toEqual([['success'], ['scanInstance'], ['scanInstance']])
})
