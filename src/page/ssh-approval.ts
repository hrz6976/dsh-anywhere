import type { ControlEvent } from '../shared/protocol.ts'
import type { sshWorkspaces } from './ssh.ts'

function approve(target: string, command: string, signal: AbortSignal): Promise<boolean> {
  const zh = navigator.language.startsWith('zh')
  const dialog = document.createElement('dialog')
  const heading = document.createElement('h2')
  heading.textContent = zh ? '允许远程命令？' : 'Allow remote command?'
  dialog.setAttribute('aria-label', heading.textContent)
  Object.assign(dialog.style, { maxWidth: 'min(560px, 92vw)', border: '0', borderRadius: '14px', padding: '24px', colorScheme: 'light dark' })
  const description = document.createElement('p')
  description.textContent = target + (zh ? ' · 使用远程账号权限执行。' : ' · Runs as the remote account.')
  const code = document.createElement('pre')
  code.textContent = command
  Object.assign(code.style, { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '45vh', overflow: 'auto', padding: '12px', background: '#8882' })
  const deny = document.createElement('button')
  deny.textContent = zh ? '拒绝' : 'Deny'
  deny.onclick = () => dialog.close()
  const allow = document.createElement('button')
  allow.textContent = zh ? '允许一次' : 'Allow once'
  allow.onclick = () => dialog.close('approved')
  for (const button of [deny, allow]) Object.assign(button.style, { cursor: 'pointer', padding: '8px 14px', marginRight: '12px', border: '1px solid #8886', borderRadius: '9px' })
  dialog.append(heading, description, code, deny, allow)
  document.body.append(dialog)
  return new Promise(resolve => {
    const abort = () => dialog.close()
    dialog.onclose = () => {
      signal.removeEventListener('abort', abort)
      dialog.remove()
      resolve(dialog.returnValue === 'approved')
    }
    dialog.showModal()
    signal.addEventListener('abort', abort, { once: true })
  })
}

export async function handleCommand(ssh: ReturnType<typeof sshWorkspaces>, event: Extract<ControlEvent, { event: 'ssh-command' }>) {
  const { workspace, command, reply } = event
  const controller = new AbortController()
  reply.onmessage = () => controller.abort()
  try {
    const target = await ssh.target(workspace)
    controller.signal.throwIfAborted()
    if (!await approve(target.label + ' · ' + target.cwd, command, controller.signal)) throw new Error('SSH command declined')
    const result = await ssh.run(workspace, command, controller.signal, target)
    reply.postMessage({ result })
  } catch (error) {
    reply.postMessage({ error: String(error) })
  } finally {
    reply.close()
  }
}
