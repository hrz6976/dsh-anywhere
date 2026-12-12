type StartPty = (cols: number, rows: number, port: MessagePort) => Promise<void>

export async function displayTerminal(container: HTMLElement, start: StartPty, signal: AbortSignal) {
  const asset = (name: string) => new URL(name + new URL(import.meta.url).search, import.meta.url).href
  const style = document.createElement('link')
  style.rel = 'stylesheet'
  style.href = asset('xterm.css')
  const ready = new Promise<void>((resolve, reject) => {
    style.onload = () => resolve()
    style.onerror = () => reject(new Error('Unable to load terminal styles'))
  })
  document.head.append(style)
  try {
    const [{ Terminal }, { FitAddon }] = await Promise.all([
      import(asset('xterm.mjs')) as Promise<typeof import('@xterm/xterm')>,
      import(asset('addon-fit.mjs')) as Promise<typeof import('@xterm/addon-fit')>,
      ready,
    ])
    signal.throwIfAborted()
    const term = new Terminal({ fontSize: 13, screenReaderMode: true })
    const fit = new FitAddon()
    const observer = new ResizeObserver(() => fit.fit())
    const { port1, port2 } = new MessageChannel()
    const done = Promise.withResolvers<string>()
    const cancel = () => done.resolve('')
    signal.addEventListener('abort', cancel, { once: true })
    try {
      term.loadAddon(fit)
      term.open(container)
      fit.fit()
      term.onResize(size => port1.postMessage(size))
      const encoder = new TextEncoder()
      term.onData(text => port1.postMessage(encoder.encode(text)))
      port1.onmessage = ({ data }) => {
        if ('exit' in data) done.resolve(data.exit)
        else term.write(data.data)
      }
      await start(term.cols, term.rows, port2)
      observer.observe(container)
      term.focus()
      const error = await done.promise
      if (error) throw new Error(error)
    } finally {
      signal.removeEventListener('abort', cancel)
      port1.close()
      observer.disconnect()
      term.dispose()
    }
  } finally {
    style.remove()
  }
}
