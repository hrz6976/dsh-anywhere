/** RPC stream numbers are local to one MessagePort, even when the node is shared. */
export function meshPorts<T>(create: () => T, dispose: (streams: T) => void) {
  const clients = new Map<MessagePort, T>()
  const detach = (port: MessagePort) => {
    const streams = clients.get(port)
    if (streams === undefined) return
    clients.delete(port)
    port.close()
    dispose(streams)
  }
  return {
    attach(port: MessagePort) {
      clients.set(port, create())
      port.addEventListener('close', () => detach(port), { once: true })
    },
    get: (port: MessagePort) => clients.get(port),
    keys: () => clients.keys(),
    values: () => clients.values(),
    detach,
  }
}

export function sharedStart<A extends unknown[], T>(start: (...args: A) => Promise<T>) {
  let pending: Promise<T> | undefined
  return (...args: A) => pending ??= start(...args).finally(() => { pending = undefined })
}
