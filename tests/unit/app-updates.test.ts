import { afterEach, expect, it, vi } from 'vitest'
import { createAppUpdates } from '../../src/page/app-updates.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function client(flush = vi.fn(async () => {})) {
  vi.useFakeTimers()
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  const window = Object.assign(new EventTarget(), { setTimeout })
  const reload = vi.fn()
  const controller = { postMessage: vi.fn() }
  const registration = Object.assign(new EventTarget(), { active: controller, update: vi.fn(async () => {}) })
  const workers = Object.assign(new EventTarget(), { controller, register: vi.fn(async () => registration) })
  vi.stubGlobal('navigator', { serviceWorker: workers })
  vi.stubGlobal('document', document)
  vi.stubGlobal('window', window)
  vi.stubGlobal('location', { reload })
  const updates = createAppUpdates('original', flush)
  updates.start()
  const report = (build: string, source: object = controller) => {
    workers.dispatchEvent(Object.assign(new Event('message'), { source, data: { type: 'dsh:build', build } }))
  }
  return { updates, registration, workers, document, controller, report, reload }
}

it('finds a controller missed at boot, ignores stale senders and dismisses only the current release', async () => {
  const { updates, controller, report, reload } = client()
  expect(controller.postMessage).toHaveBeenCalledWith('dsh:get-build')
  report('original')
  report('wrong-worker', {})
  await vi.advanceTimersByTimeAsync(0)
  expect(updates.getSnapshot().phase).toBe('current')
  report('next')
  updates.dismiss()
  report('next')
  expect(updates.getSnapshot()).toMatchObject({ available: 'next', dismissed: true })
  report('newest')
  expect(updates.getSnapshot()).toMatchObject({ available: 'newest', dismissed: false })
  report('original')
  expect(updates.getSnapshot().available).toBeNull()
  expect(reload).not.toHaveBeenCalled()
})

it('checks at launch and on foregrounding, skipping the hidden periodic check', async () => {
  const { document, registration } = client()
  await vi.advanceTimersByTimeAsync(0)
  expect(registration.update).toHaveBeenCalledTimes(1)
  document.visibilityState = 'hidden'
  await vi.advanceTimersByTimeAsync(15 * 60_000)
  expect(registration.update).toHaveBeenCalledTimes(1)
  document.visibilityState = 'visible'
  document.dispatchEvent(new Event('visibilitychange'))
  await vi.advanceTimersByTimeAsync(15 * 60_000)
  expect(registration.update).toHaveBeenCalledTimes(3)
})

it('keeps the current tab on a failed or stalled flush and reloads once on retry', async () => {
  const flush = vi.fn(async () => {}).mockRejectedValueOnce(new Error('cannot save'))
    .mockImplementationOnce(() => new Promise<void>(() => {}))
  const { updates, report, reload } = client(flush)
  report('next')
  await updates.reload()
  expect(updates.getSnapshot().phase).toBe('saveFailed')
  const pending = updates.reload()
  await vi.advanceTimersByTimeAsync(15_000)
  await pending
  expect(updates.getSnapshot().phase).toBe('saveFailed')
  expect(reload).not.toHaveBeenCalled()
  await Promise.all([updates.reload(), updates.reload()])
  expect(flush).toHaveBeenCalledTimes(3)
  expect(reload).toHaveBeenCalledOnce()
})

it('registers again after a failed first install leaves no active worker', async () => {
  const { registration, workers, updates } = client()
  const installing = Object.assign(new EventTarget(), { state: 'installing' })
  Object.assign(registration, { active: null, installing })
  await vi.advanceTimersByTimeAsync(0)
  expect(updates.getSnapshot().phase).toBe('installing')
  Object.assign(registration, { installing: null })
  installing.state = 'redundant'
  installing.dispatchEvent(new Event('statechange'))
  expect(updates.getSnapshot().phase).toBe('failed')
  await updates.check()
  expect(workers.register).toHaveBeenCalledTimes(2)
  expect(updates.getSnapshot().phase).not.toBe('current')
})
