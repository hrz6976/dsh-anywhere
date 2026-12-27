import { quote, sshRoot, sshScript } from '../shared/ssh-workspace.ts'
import type { RemoteHostConfig } from '../remote/types.ts'
import type { RemoteHostStore } from '../remote/host-store.ts'
import type { ControlEvent, HostPreferencesStatus } from '../shared/protocol.ts'
import { RemoteSshWorkerClient } from '../worker/remote/client.ts'
import { isTailnetHost } from '../worker/net/address.ts'
import { ipv4InCidr } from '../worker/easytier/protocol.ts'
import type { MeshPlugins } from './mesh-plugins.ts'
import { lastSubnet, savedNode } from './mesh-startup.ts'
import { createHostChrome } from './host-chrome.ts'

interface SshNetwork {
  preferences(): Promise<HostPreferencesStatus>
  meshes: MeshPlugins['getSnapshot']
}

export function shellPath(path: string): string {
  if (/[\r\n\0]/.test(path)) throw new Error('Invalid directory')
  if (!path || path === '~') return '"$HOME"'
  if (path.startsWith('~/')) return '"$HOME"/' + quote(path.slice(2))
  if (!path.startsWith('/')) throw new Error('Use an absolute directory or ~/path')
  return quote(path)
}

export async function connectSsh(store: RemoteHostStore, id: string, network: SshNetwork, workerUrl: URL, signal: AbortSignal, directory?: string) {
  const host = store.getHost(id)
  if (!host) throw new Error('Unknown SSH host')
  if (!['auto', 'tailscale', 'easytier'].includes(host.transport)) throw new Error('Select an SSH network')
  const secret = store.getHostSecret(id)
  const cd = 'cd ' + shellPath(directory ?? host.workingDirectory ?? '')
  const meshes = network.meshes()
  const [prefs, ts, et] = await Promise.all([
    network.preferences(), meshes.tailscale?.api.getStatus(), meshes.easytier?.api.getStatus(),
  ])
  const config = et?.config ?? await savedNode('easytier')
  const cidr = config?.ipv4 || et?.ipv4 || lastSubnet()
  const tail = isTailnetHost(host.host, ts?.netMap ?? null)
  const easy = !!cidr && ipv4InCidr(host.host, cidr)
  const automatic = host.transport === 'auto'
  if (automatic && easy && tail) throw new Error('Ambiguous SSH destination. Choose a private network.')
  const transport = automatic ? tail ? 'tailscale' : easy ? 'easytier' : prefs.networkBackend : host.transport
  const viaExit = automatic && !tail && !easy
  if (viaExit && prefs.networkError) throw new Error(prefs.networkError)
  if (transport === 'tailscale' && (ts?.ipnState !== 'Running' || (viaExit && !ts.config.exitNodeId))) {
    throw new Error('Tailscale route unavailable')
  }
  if (transport === 'easytier' && (!et?.running || (viaExit && !et.config.exitNodes?.length))) {
    throw new Error('EasyTier route unavailable')
  }
  if (transport === 'wisp' && !prefs.effectiveWispUrl) throw new Error('Wisp route unavailable')
  const lifetime = transport === 'wisp' ? undefined : meshes[transport]?.signal
  lifetime?.throwIfAborted()
  signal.throwIfAborted()
  const assertCurrent = () => {
    if (JSON.stringify(store.getHost(id)) !== JSON.stringify(host)) throw new Error('SSH host changed during connection')
  }
  assertCurrent()
  if ((host.authMethod === 'password' && !secret?.password) || (host.authMethod === 'privateKey' && !secret?.privateKeyPem)) {
    throw new Error(/^zh\b/i.test(document.documentElement.lang || navigator.language)
      ? '请编辑主机，重新输入 SSH 凭据。' : 'Edit this host to enter SSH credentials again.')
  }
  // Each connection owns its worker and socket. A settings change only affects new dials.
  const worker = new Worker(workerUrl, { type: 'module', name: 'dsh-ssh-' + id })
  const client = new RemoteSshWorkerClient(worker)
  // A running PTY uses its own MessagePort. Terminating the worker skips its exit message.
  const disconnected = new AbortController()
  const close = () => {
    lifetime?.removeEventListener('abort', close)
    signal.removeEventListener('abort', close)
    disconnected.abort()
    client.close()
  }
  lifetime?.addEventListener('abort', close, { once: true })
  signal.addEventListener('abort', close, { once: true })
  worker.onerror = close
  const chrome = createHostChrome({
    onCancel: close,
    onRespondHostKey: (key, accept) => { void client.sshRespondHostKey(key, accept).catch(() => {}) },
  })
  const off = client.onEvent(evt => {
    if (evt.event === 'hostKeyVerify') chrome.showHostKeyPrompt(evt.info)
    if (evt.event === 'sshCheckUrl') chrome.showAuthUrl('Tailscale SSH', evt.banner, evt.url)
  })
  try {
    if (transport === 'tailscale') await client.attachTailscalePort(meshes.tailscale!.port())
    if (transport === 'easytier') await client.attachEasyTierPort(meshes.easytier!.port())
    const conn = await client.sshConnect({
      transport, host: host.host, port: host.port, username: host.username, authMethod: host.authMethod,
      password: secret?.password, privateKeyPem: secret?.privateKeyPem, passphrase: secret?.passphrase,
      expectedFingerprint: host.hostKeyFingerprint, wispUrl: prefs.effectiveWispUrl,
    })
    assertCurrent()
    if (!host.hostKeyFingerprint) await store.setHostPin(id, conn.hostKeyType, conn.hostKeyFingerprint)
    const script = (command: string) => sshScript(cd + ' || exit 1\n' + command)
    const exec = (command: string, timeout = 30_000) => client.sshExec(conn.connId, script(command), timeout)
    const result = await exec('pwd -P')
    const cwd = result.stdout.replace(/\r?\n$/, '')
    if (result.exitCode || !cwd.startsWith('/') || /[\r\n]/.test(cwd)) throw new Error(result.stderr || 'SSH directory unavailable')
    const terminal = (cols: number, rows: number, port: MessagePort) =>
      client.terminal(conn.connId, script('exec "${SHELL:-/bin/sh}" -i'), cols, rows, port)
    const pinned = identity(host.hostKeyFingerprint ? host : { ...host, hostKeyType: conn.hostKeyType, hostKeyFingerprint: conn.hostKeyFingerprint })
    return { cwd, exec, terminal, close, identity: pinned, disconnected: disconnected.signal }
  } catch (err) {
    close()
    signal.throwIfAborted()
    throw err
  } finally {
    off()
    chrome.dispose()
  }
}


type Binding = { id: string; identity: string; cwd: string; label: string }
const bindingKey = (workspace: string) => 'dsh-browser:ssh:' + workspace

function identity(host: RemoteHostConfig): string {
  return JSON.stringify([host.host, host.port, host.username, host.transport, host.authMethod,
    host.hostKeyType, host.hostKeyFingerprint])
}

/** A task is pinned to its original account, fingerprint and resolved directory. */
export function sshWorkspaces(store: () => Promise<RemoteHostStore>, network: SshNetwork, url: URL, ensureDirectory: (path: string) => Promise<void>) {
  const open = async (id: string, signal = new AbortController().signal, directory?: string) =>
    connectSsh(await store(), id, network, url, signal, directory)
  const binding = (workspace: string): Binding | null =>
    JSON.parse(localStorage.getItem(bindingKey(workspace)) ?? 'null') as Binding | null
  const target = async (workspace: string) => {
    const saved = binding(workspace)
    if (!saved) throw new Error('Choose an SSH workspace first')
    const host = (await store()).getHost(saved.id)
    if (!host || identity(host) !== saved.identity) throw new Error('SSH target changed. Start a new task.')
    return { ...saved, label: host.username + '@' + host.host + ':' + host.port }
  }
  async function verified(workspace: string, signal?: AbortSignal) {
    const expected = await target(workspace)
    const ssh = await open(expected.id, signal, expected.cwd)
    try {
      const current = await target(workspace)
      if (current.id !== expected.id || current.identity !== expected.identity || current.cwd !== expected.cwd
        || ssh.identity !== expected.identity || ssh.cwd !== expected.cwd) throw new Error('SSH target changed')
      return ssh
    } catch (err) {
      ssh.close()
      throw err
    }
  }
  return {
    binding,
    displayPath(path: string) {
      if (!path.startsWith(sshRoot)) return path
      const parts = path.slice(sshRoot.length).split('/')
      const saved = binding(sshRoot + parts.slice(0, 2).join('/'))
      if (!saved) return path
      return parts.length === 2 ? saved.cwd : saved.cwd.replace(/\/$/, '') + '/' + parts.slice(2).join('/')
    },
    async directory(id: string, path?: string, signal?: AbortSignal) {
      const ssh = await open(id, signal, path)
      try {
        const { cwd } = ssh
        const listing = await ssh.exec(String.raw`for f in * .[!.]* ..?*; do [ -d "$f" ] && [ ! -L "$f" ] && printf "%s\0" "$f"; done; :`)
        if (listing.exitCode) throw new Error(listing.stderr || 'Cannot list SSH directory')
        const crumbs = [{ name: '/', path: '/', hidden: false }]
        let parent = ''
        for (const name of cwd.split('/').filter(Boolean)) {
          parent += '/' + name
          crumbs.push({ name, path: parent, hidden: false })
        }
        const entries = listing.stdout.split('\0').slice(0, -1)
          .filter(name => name && !/[/\r\n]/.test(name) && name !== '.' && name !== '..')
          .sort().map(name => ({ name, path: parent + '/' + name, hidden: name.startsWith('.') }))
        return { path: cwd, home: '/', crumbs, entries, truncated: false }
      } finally { ssh.close() }
    },
    async createDirectory(id: string, path: string, name: string) {
      if (!name || name === '.' || name === '..' || name.includes('/')) throw new Error('Invalid directory')
      const ssh = await open(id, undefined, path)
      try {
        const child = ssh.cwd.replace(/\/$/, '') + '/' + name
        const result = await ssh.exec('mkdir ' + shellPath(child))
        if (result.exitCode) throw new Error(result.stderr || 'Cannot create SSH directory')
        return child
      } finally { ssh.close() }
    },
    async workspace(id: string, cwd: string, signal?: AbortSignal) {
      const ssh = await open(id, signal, cwd)
      ssh.close()
      if (cwd !== ssh.cwd) throw new Error('SSH directory changed')
      const host = (await store()).getHost(id)
      if (!host || identity(host) !== ssh.identity) throw new Error('SSH target changed')
      const value = { id, identity: ssh.identity, cwd }
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)))
      const key = Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('')
      const path = sshRoot + key + '/' + (cwd.split('/').pop() || 'root')
      await ensureDirectory(path)
      signal?.throwIfAborted()
      localStorage.setItem(bindingKey(path), JSON.stringify({ ...value, label: host.label }))
      return path
    },
    async terminal({ workspace, cols, rows, io, reply }: Extract<ControlEvent, { event: 'ssh-terminal' }>) {
      const controller = new AbortController()
      reply.onmessage = () => controller.abort()
      try {
        const ssh = await verified(workspace, controller.signal)
        await ssh.terminal(cols, rows, io)
        ssh.disconnected.throwIfAborted()
        reply.postMessage({ ready: true })
        await new Promise<void>(resolve => ssh.disconnected.addEventListener('abort', () => resolve(), { once: true }))
        if (!controller.signal.aborted) reply.postMessage({ error: 'SSH disconnected' })
      } catch (error) {
        reply.postMessage({ error: String(error) })
      } finally {
        controller.abort()
        reply.close()
        io.close()
      }
    },
    target,
    async check(id: string, signal?: AbortSignal) {
      const ssh = await open(id, signal)
      ssh.close()
      return ssh.cwd
    },
    async run(workspace: string, command: string, signal?: AbortSignal) {
      const ssh = await verified(workspace, signal)
      try {
        return await ssh.exec(command)
      } finally { ssh.close() }
    },
  }
}
