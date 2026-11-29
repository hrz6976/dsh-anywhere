import type { ControlClient } from './control.ts'

const labels = {
  storage: 'Opening local storage…',
  download: 'Loading the runtime archive…',
  unpack: 'Unpacking the runtime…',
  restore: 'Restoring your workspace…',
  host: 'Starting host plugins…',
  client: 'Loading the interface plugins…',
}

export function trackBoot(ctrl: ControlClient, worker: Worker, onMounted: () => void) {
  const panel = document.querySelector<HTMLElement>('#boot-progress')!
  const bar = panel.querySelector('progress')!
  const status = panel.querySelector('[role=status]')!
  const detail = panel.querySelector('small')!
  const root = document.getElementById('root')!
  let phase = 'runtime'
  performance.mark('dsh:runtime')

  function update(next: keyof typeof labels, bytes?: number): void {
    if (phase === 'error' || (phase === 'client' && next !== 'client')) return
    if (next !== phase) {
      phase = next
      performance.mark('dsh:' + next)
      status.textContent = labels[next]
      bar.removeAttribute('value')
      detail.textContent = ''
    }
    if (bytes !== undefined) {
      bar.value = bytes
      detail.textContent = (bytes / 1e6).toFixed(1) + ' / ' + (bar.max / 1e6).toFixed(1) + ' MB'
    }
  }
  function fail(message: string): void {
    phase = 'error'
    status.textContent = 'Startup failed'
    detail.textContent = message
    bar.hidden = true
  }
  const onError = (event: ErrorEvent): void => fail(event.message || 'Could not load the runtime worker.')
  worker.addEventListener('error', onError)
  const unsubscribe = ctrl.onEvent(event => {
    if (event.event === 'boot') update(event.phase, event.bytes)
    if (event.event === 'boot-error') fail(event.message)
  })
  const observer = new MutationObserver(() => {
    if (!root.firstElementChild || root.querySelector('[data-dsh-boot-spinner]')) return
    if (!root.querySelector('[data-dsh-boot]')) {
      performance.mark('dsh:mounted')
      onMounted()
    }
    observer.disconnect()
    worker.removeEventListener('error', onError)
    unsubscribe()
    panel.remove()
  })
  observer.observe(root, { childList: true, subtree: true })
  return { client: () => update('client'), fail }
}
