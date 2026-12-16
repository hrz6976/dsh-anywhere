interface MeshClient {
  flush(): Promise<unknown>
  close(): void
}

/** A plugin owns one lazy Worker and one host attachment, plus any short-lived SSH connections. */
export function meshWorker<C extends MeshClient>(
  url: URL, name: string, connect: (worker: Worker) => C,
  makePort: (worker: Worker) => MessagePort, attach: (port: MessagePort | null) => Promise<unknown>,
) {
  let lifetime = new AbortController()
  let worker: Worker | undefined
  let client: C | undefined
  let attached: Promise<unknown> | undefined
  function port() {
    lifetime.signal.throwIfAborted()
    if (!worker) throw new Error(`${name} is offline`)
    return makePort(worker)
  }
  function close() {
    client?.close()
    worker?.terminate()
    worker = client = attached = undefined
  }
  return {
    get signal() { return lifetime.signal },
    port,
    get client() { return client },
    async ready() {
      const { signal } = lifetime
      signal.throwIfAborted()
      if (!client) {
        worker = new Worker(url, { type: 'module', name })
        client = connect(worker)
      }
      attached ??= attach(port()).catch(error => { if (!signal.aborted) attached = undefined; throw error })
      await attached
      signal.throwIfAborted()
      return client
    },
    // A successful logout/reset has already persisted state. Retire its SSH
    // connections without disabling the plugin for the next sign-in.
    disconnect() {
      if (lifetime.signal.aborted || !worker) return
      lifetime.abort()
      void attach(null).catch(console.error)
      close()
      lifetime = new AbortController()
    },
    dispose() {
      lifetime.abort()
      if (!client || !worker) return
      void attach(null).catch(console.error)
      // A wedged WASM runtime must not keep the node alive after removal.
      const timer = setTimeout(close, 1000)
      void client.flush().catch(console.error).finally(() => { clearTimeout(timer); close() })
    },
  }
}
