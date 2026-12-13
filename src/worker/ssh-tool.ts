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

export const sshToolModule = { __esModule: true, execute }
