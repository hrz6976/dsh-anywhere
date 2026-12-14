import { IOS_APP } from '../shared/protocol.ts'

type Phase = 'unsupported' | 'checking' | 'installing' | 'current' | 'failed' | 'ready' | 'reloading' | 'saveFailed'
interface UpdateState {
  phase: Phase
  build: string
  available: string | null
  dismissed: boolean
}

/** The installed shell serves the next navigation. Each open tab decides when it can reload. */
export function createAppUpdates(build: string, flush: () => Promise<unknown>) {
  const workers = IOS_APP ? undefined : navigator.serviceWorker
  let state: UpdateState = { phase: workers ? 'checking' : 'unsupported', build, available: null, dismissed: false }
  const listeners = new Set<() => void>()
  function publish(patch: Partial<UpdateState>) {
    state = { ...state, ...patch }
    for (const listener of listeners) listener()
  }

  // A controller can change while the runtime is still mounting, or while this page is frozen.
  // Compare actual build ids, including on first claim, instead of counting controller changes.
  const identify = () => workers?.controller?.postMessage('dsh:get-build')
  let registration: ServiceWorkerRegistration | undefined
  let checking = false
  function observeInstall() {
    const worker = registration?.installing
    if (!worker) return
    if (!state.available) publish({ phase: 'installing' })
    const settled = () => {
      if (worker.state !== 'activated' && worker.state !== 'redundant') return
      worker.removeEventListener('statechange', settled)
      if (worker.state === 'redundant' && !state.available) publish({ phase: 'failed' })
    }
    worker.addEventListener('statechange', settled)
  }
  async function check() {
    if (!workers || checking || registration?.installing || state.phase === 'reloading') return
    checking = true
    if (!state.available) publish({ phase: 'checking' })
    try {
      // A failed first installation leaves a registration with no worker to update.
      if (!registration?.active && !registration?.waiting) {
        registration = await workers.register('./sw.js', { scope: './', updateViaCache: 'none' })
        registration.addEventListener('updatefound', observeInstall)
        observeInstall()
      }
      if (!registration.installing && registration.active) await registration.update()
      if (!state.available && !registration.installing && !registration.waiting && state.phase === 'checking') {
        publish({ phase: registration.active ? 'current' : 'failed' })
      }
    } catch {
      if (!state.available) publish({ phase: 'failed' })
    } finally {
      checking = false
    }
  }

  function start() {
    if (!workers) return
    workers.addEventListener('message', event => {
      const data = event.data
      if (event.source !== workers.controller || data?.type !== 'dsh:build' || typeof data.build !== 'string') return
      if (data.build === build) {
        if (state.available || (state.phase === 'installing' && !registration?.installing)) {
          publish({ phase: 'current', available: null })
        }
      } else if (data.build !== state.available) {
        publish({ phase: 'ready', available: data.build, dismissed: false })
      }
    })
    workers.addEventListener('controllerchange', identify)
    const resume = () => {
      if (document.visibilityState !== 'visible') return
      identify()
      void check()
    }
    window.addEventListener('online', resume)
    window.addEventListener('pageshow', e => { if (e.persisted) resume() })
    document.addEventListener('visibilitychange', resume)
    setInterval(resume, 15 * 60_000)
    identify()
    void check()
  }

  async function reload() {
    if (!state.available || state.phase === 'reloading') return
    publish({ phase: 'reloading' })
    let timer: number | undefined
    try {
      await Promise.race([flush(), new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error('Save timed out')), 15_000)
      })])
      location.reload()
    } catch {
      publish({ phase: 'saveFailed' })
    } finally {
      clearTimeout(timer)
    }
  }
  return {
    start, check, reload,
    dismiss: () => publish({ dismissed: true }),
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export type AppUpdates = ReturnType<typeof createAppUpdates>
