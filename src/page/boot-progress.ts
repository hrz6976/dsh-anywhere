import { WHALE_ARTWORK } from '../../vendor/deepseek-harness/packages/client/ui-brand-official/src/client/home-whale/artwork.ts'
import { attachPixelWhale } from '../../vendor/deepseek-harness/packages/client/ui-brand-official/src/client/home-whale/renderer.ts'
import type { ControlClient } from './control.ts'

// Before the UI's locale service exists the only signal is the browser language, as in the browser-workspace plugin.
const T = /^zh\b/i.test(navigator.language)
  ? {
      runtime: '正在启动', storage: '正在加载存储', download: '正在加载启动资源', unpack: '正在解压运行时',
      restore: '正在恢复工作区', host: '正在启动插件', client: '正在准备界面',
      failed: '启动失败', workerError: '无法加载运行时 Worker。',
    }
  : {
      runtime: 'Starting up', storage: 'Opening local storage', download: 'Loading startup files', unpack: 'Unpacking the runtime',
      restore: 'Restoring your workspace', host: 'Starting plugins', client: 'Preparing the interface',
      failed: 'Startup failed', workerError: 'Could not load the runtime worker.',
    }

export function trackBoot(ctrl: ControlClient, worker: Worker, onMounted: () => void) {
  const panel = document.querySelector<HTMLElement>('#boot-progress')!
  const bar = panel.querySelector('progress')!
  const status = panel.querySelector('[role=status]')!
  const detail = panel.querySelector('small')!
  const root = document.getElementById('root')!
  // The home page's whale breaches on repeat until the UI takes over; play() ignores calls mid-breach.
  const canvas = panel.querySelector('canvas')!
  const whale = attachPixelWhale(canvas, WHALE_ARTWORK, canvas.dataset.atlas!)
  whale.play()
  const loop = setInterval(whale.play, 500)
  const stopWhale = (): void => { clearInterval(loop); whale.dispose() }
  let phase = 'runtime'
  status.textContent = T.runtime
  performance.mark('dsh:runtime')

  const loaded = { vfs: 0, kernel: 0, alpine: 0 }
  function recordBytes(asset: keyof typeof loaded, bytes: number): void {
    if (phase === 'error') return
    loaded[asset] = Math.max(loaded[asset], bytes)
    bar.value = loaded.vfs + loaded.kernel + loaded.alpine
    detail.textContent = (bar.value / 1e6).toFixed(1) + ' / ' + (bar.max / 1e6).toFixed(1) + ' MB'
  }

  function update(next: 'storage' | 'download' | 'unpack' | 'restore' | 'host' | 'client', bytes?: number): void {
    if (phase === 'error' || (phase === 'client' && next !== 'client')) return
    if (next !== phase) {
      phase = next
      performance.mark('dsh:' + next)
      status.textContent = T[next]
    }
    if (bytes !== undefined) recordBytes('vfs', bytes)
  }
  function fail(message: string): void {
    phase = 'error'
    status.textContent = T.failed
    detail.textContent = message
    bar.hidden = true
    stopWhale()
  }
  const onError = (event: ErrorEvent): void => fail(event.message || T.workerError)
  worker.addEventListener('error', onError)
  const unsubscribe = ctrl.onEvent(event => {
    if (event.event === 'boot') update(event.phase, event.bytes)
    if (event.event === 'vm-asset') recordBytes(event.asset, event.loaded)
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
    stopWhale()
    panel.remove()
  })
  observer.observe(root, { childList: true, subtree: true })
  return { client: () => update('client'), fail }
}

/** Lightweight boot progress tracker for Remote Mode (no local `dsh-host` Worker or VFS download). */
export function trackRemoteBoot(onMounted: () => void) {
  const panel = document.querySelector<HTMLElement>('#boot-progress')!
  const bar = panel.querySelector('progress')!
  const status = panel.querySelector('[role=status]')!
  const detail = panel.querySelector('small')!
  const root = document.getElementById('root')!
  const canvas = panel.querySelector('canvas')!
  const whale = attachPixelWhale(canvas, WHALE_ARTWORK, canvas.dataset.atlas!)
  whale.play()
  const loop = setInterval(whale.play, 500)
  const stopWhale = (): void => { clearInterval(loop); whale.dispose() }

  bar.hidden = true
  status.textContent = T.runtime
  performance.mark('dsh:remote-runtime')

  const observer = new MutationObserver(() => {
    if (!root.firstElementChild || root.querySelector('[data-dsh-boot-spinner]')) return
    if (!root.querySelector('[data-dsh-boot]')) {
      performance.mark('dsh:mounted')
      onMounted()
    }
    observer.disconnect()
    stopWhale()
    panel.remove()
  })
  observer.observe(root, { childList: true, subtree: true })

  return {
    update(heading: string, sub = ''): void {
      status.textContent = heading
      detail.textContent = sub
    },
    client(): void {
      status.textContent = T.client
      detail.textContent = ''
    },
    fail(message: string): void {
      status.textContent = T.failed
      detail.textContent = message
      stopWhale()
    },
  }
}
