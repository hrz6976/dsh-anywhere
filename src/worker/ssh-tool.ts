import type { RemoteSshExecResult } from './remote/protocol.ts'
import type { ControlEvent } from '../shared/protocol.ts'

let page: MessagePort | undefined
export function attachSshTools(port: MessagePort) { page = port }

async function execute(workspace: string, command: string, signal: AbortSignal): Promise<RemoteSshExecResult> {
  if (!page) throw new Error('Browser page is unavailable')
  signal.throwIfAborted()
  const { port1, port2 } = new MessageChannel()
  const result = Promise.withResolvers<RemoteSshExecResult>()
  const cancel = () => {
    port1.postMessage('cancel')
    result.reject(signal.reason)
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    port1.onmessage = ({ data }) => {
      if (data.error) result.reject(new Error(data.error))
      else result.resolve(data.result)
    }
    page.postMessage({ event: 'ssh-command', workspace, command, reply: port2 } satisfies ControlEvent, [port2])
    return await result.promise
  } finally {
    signal.removeEventListener('abort', cancel)
    port1.close()
  }
}

// The PTY data goes directly between workers. The page owns the verified
// connection and reports disconnects even when the SSH worker crashes.
async function terminal(workspace: string, cols: number, rows: number, onData: (data: Uint8Array) => void, signal?: AbortSignal) {
  if (!page) throw new Error('Browser page is unavailable')
  signal?.throwIfAborted()
  const { port1: control, port2: reply } = new MessageChannel()
  const { port1: stream, port2: io } = new MessageChannel()
  const ready = Promise.withResolvers<void>()
  const done = Promise.withResolvers<string>()
  const close = (error: string) => {
    control.postMessage('close')
    control.close()
    stream.close()
    ready.reject(new Error(error || 'SSH terminal closed'))
    done.resolve(error)
  }
  const abort = () => close('')
  signal?.addEventListener('abort', abort, { once: true })
  control.onmessage = ({ data }) => data.ready ? ready.resolve() : close(data.error)
  stream.onmessage = ({ data }) => 'exit' in data ? close(data.exit) : onData(data.data)
  page.postMessage({ event: 'ssh-terminal', workspace, cols, rows, io, reply } satisfies ControlEvent, [io, reply])
  try {
    await ready.promise
  } finally {
    // The signal cancels allocation only. The published handle owns the PTY.
    signal?.removeEventListener('abort', abort)
  }
  const encoder = new TextEncoder()
  return {
    done: done.promise,
    write: (data: string) => stream.postMessage(encoder.encode(data)),
    resize: (cols: number, rows: number) => stream.postMessage({ cols, rows }),
    close: abort,
  }
}

export const sshToolModule = { __esModule: true, execute, terminal }
