import { expect, test, vi } from 'vitest'
import events, { addAbortListener } from '#dsh-runtime/node/builtin_modules/implemented/events.ts'

test('auxiliary model cancellation observes abort once and releases disposed listeners', () => {
  const controller = new AbortController()
  const cancelled = vi.fn()
  const finished = vi.fn()
  using active = addAbortListener(controller.signal, cancelled)
  events.addAbortListener(controller.signal, finished)[Symbol.dispose]()
  controller.abort()
  controller.abort()
  expect(cancelled).toHaveBeenCalledOnce()
  expect(finished).not.toHaveBeenCalled()
})

test('a lookup that starts after cancellation receives an asynchronous abort', async () => {
  const cancelled = vi.fn()
  using active = addAbortListener(AbortSignal.abort(), cancelled)
  expect(cancelled).not.toHaveBeenCalled()
  await Promise.resolve()
  expect(cancelled).toHaveBeenCalledOnce()
})
