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
  const workers = Object.assign(new EventTarget(), { controller, getRegistration: async () => registration, register: vi.fn(async () => registration) })
  vi.stubGlobal('navigator', { serviceWorker: workers })
  vi.stubGlobal('document', document)
  vi.stubGlobal('window', window)
  vi.stubGlobal('location', { reload })
  const updates = createAppUpdates('original', flush)
  const launch = updates.start()
  const report = (build: string, source: object = controller) => {
    workers.dispatchEvent(Object.assign(new Event('message'), { source, data: { type: 'dsh:build', build } }))
  }
  return { launch, updates, registration, workers, document, controller, report, reload }
}

it('finds a controller missed at boot, ignores stale senders and dismisses only the current release', async () => {
  const { updates, controller, report, reload } = client()
  await vi.advanceTimersByTimeAsync(0)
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

it('checks on launch and explicit request only', async () => {
  const { document, registration, launch, report, updates } = client()
  await vi.advanceTimersByTimeAsync(0)
  report('original')
  expect(await launch).toBe(false)
  window.dispatchEvent(new Event('online'))
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
  document.dispatchEvent(new Event('visibilitychange'))
  await vi.advanceTimersByTimeAsync(60 * 60_000)
  expect(registration.update).toHaveBeenCalledTimes(1)
  await updates.check()
  expect(registration.update).toHaveBeenCalledTimes(2)
})

it('switches builds only when the new controller is ready during launch', async () => {
  const { report, launch } = client()
  await vi.advanceTimersByTimeAsync(0)
  report('next')
  expect(await launch).toBe(true)
})

it('opens the cached build on a slow check and leaves a late update for the user', async () => {
  const { registration, report, launch, updates, reload } = client()
  registration.update.mockImplementation(() => new Promise<void>(() => {}))
  await vi.advanceTimersByTimeAsync(5000)
  expect(await launch).toBe(false)
  report('next')
  expect(updates.getSnapshot().phase).toBe('ready')
  expect(reload).not.toHaveBeenCalled()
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
  expect(workers.register).toHaveBeenCalledOnce()
  expect(updates.getSnapshot().phase).not.toBe('current')
})
