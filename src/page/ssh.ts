import { sshRoot } from '../shared/ssh-workspace.ts'
import { displayTerminal } from './ssh-terminal.ts'
import type { RemoteHostConfig } from '../remote/types.ts'
import type { RemoteHostStore } from '../remote/host-store.ts'
import type { HostPreferencesStatus } from '../shared/protocol.ts'
import { RemoteSshWorkerClient } from '../worker/remote/client.ts'
import { isTailnetHost } from '../worker/net/address.ts'
import { ipv4InCidr, type EasyTierStatus } from '../worker/easytier/protocol.ts'
import type { TailscaleStatus } from '../worker/tailscale/protocol.ts'
import { createHostChrome } from './host-chrome.ts'

interface SshNetwork {
  preferences(): Promise<HostPreferencesStatus>
  tailscale(): Promise<TailscaleStatus>
  easytier(): Promise<EasyTierStatus>
  tailscalePort(): MessagePort
  easytierPort(): MessagePort
}

export function shellPath(path: string): string {
  if (/[\r\n\0]/.test(path)) throw new Error('Invalid directory')
  if (!path || path === '~') return '"$HOME"'
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
  if (path.startsWith('~/')) return '"$HOME"/' + quote(path.slice(2))
  if (!path.startsWith('/')) throw new Error('Use an absolute directory or ~/path')
  return quote(path)
}

export async function connectSsh(store: RemoteHostStore, id: string, network: SshNetwork, workerUrl: URL, signal: AbortSignal, directory?: string) {
  const host = store.getHost(id)
  if (!host) throw new Error('Unknown SSH host')
  if (!['auto', 'tailscale', 'easytier'].includes(host.transport)) throw new Error('Select an SSH network')
  const cd = 'cd ' + shellPath(directory ?? host.workingDirectory ?? '')
  const [prefs, ts, et] = await Promise.all([network.preferences(), network.tailscale(), network.easytier()])
  const cidr = et.config.ipv4 || et.ipv4
  const tail = isTailnetHost(host.host, ts.netMap)
  const easy = !!cidr && ipv4InCidr(host.host, cidr)
  const automatic = host.transport === 'auto'
  if (automatic && easy && tail) throw new Error('Ambiguous SSH destination. Choose a private network.')
  const transport = automatic ? tail ? 'tailscale' : easy ? 'easytier' : prefs.networkBackend : host.transport
  const viaExit = automatic && !tail && !easy
  if (viaExit && prefs.networkError) throw new Error(prefs.networkError)
  if (transport === 'tailscale' && (ts.ipnState !== 'Running' || (viaExit && !ts.config.exitNodeId))) {
    throw new Error('Tailscale route unavailable')
  }
  if (transport === 'easytier' && (!et.running || (viaExit && !et.config.exitNodes?.length))) {
    throw new Error('EasyTier route unavailable')
  }
  if (transport === 'wisp' && !prefs.effectiveWispUrl) throw new Error('Wisp route unavailable')
  signal.throwIfAborted()
  const secret = store.getHostSecret(id)
  if ((host.authMethod === 'password' && !secret?.password) || (host.authMethod === 'privateKey' && !secret?.privateKeyPem)) {
    throw new Error(/^zh\b/i.test(document.documentElement.lang || navigator.language)
      ? '请编辑主机，重新输入 SSH 凭据。' : 'Edit this host to enter SSH credentials again.')
  }
  // Each connection owns its worker and socket. A settings change only affects new dials.
  const worker = new Worker(workerUrl, { type: 'module', name: 'dsh-ssh-' + id })
  const client = new RemoteSshWorkerClient(worker)
  const close = () => client.close()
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
    if (transport === 'tailscale') await client.attachTailscalePort(network.tailscalePort())
    if (transport === 'easytier') await client.attachEasyTierPort(network.easytierPort())
    const conn = await client.sshConnect({
      transport, host: host.host, port: host.port, username: host.username, authMethod: host.authMethod,
      password: secret?.password, privateKeyPem: secret?.privateKeyPem, passphrase: secret?.passphrase,
      expectedFingerprint: host.hostKeyFingerprint, wispUrl: prefs.effectiveWispUrl,
    })
    const current = store.getHost(id)
    if (!current || JSON.stringify(current) !== JSON.stringify(host)) throw new Error('SSH host changed during verification')
    if (!host.hostKeyFingerprint) await store.setHostPin(id, conn.hostKeyType, conn.hostKeyFingerprint)
    const exec = (command: string, timeout = 30_000) => client.sshExec(conn.connId, cd + ' || exit 1\n' + command, timeout)
    const result = await exec('pwd -P')
    const cwd = result.stdout.replace(/\r?\n$/, '')
    if (result.exitCode || !cwd.startsWith('/') || /[\r\n]/.test(cwd)) throw new Error(result.stderr || 'SSH directory unavailable')
    const terminal = (cols: number, rows: number, port: MessagePort) =>
      client.terminal(conn.connId, cd + ' || exit 1\nexec "${SHELL:-/bin/sh}" -i', cols, rows, port)
    const pinned = identity(host.hostKeyFingerprint ? host : { ...host, hostKeyType: conn.hostKeyType, hostKeyFingerprint: conn.hostKeyFingerprint })
    return { cwd, exec, terminal, close, identity: pinned }
  } catch (err) {
    close()
    signal.throwIfAborted()
    throw err
  } finally {
    off()
    chrome.dispose()
  }
}


type Binding = { id: string; identity: string; cwd: string; draft?: boolean }
const bindingKey = (session: string) => 'dsh-browser:ssh:' + session

function identity(host: RemoteHostConfig): string {
  return JSON.stringify([host.host, host.port, host.username, host.transport, host.authMethod,
    host.hostKeyType, host.hostKeyFingerprint])
}

/** A task is pinned to its original account, fingerprint and resolved directory. */
export function sshWorkspaces(store: () => Promise<RemoteHostStore>, network: SshNetwork, url: URL, ensureDirectory: (path: string) => Promise<void>) {
  const open = async (id: string, signal = new AbortController().signal, directory?: string) =>
    connectSsh(await store(), id, network, url, signal, directory)
  const binding = (session: string): Binding | null =>
    JSON.parse(localStorage.getItem(bindingKey(session)) ?? 'null') as Binding | null
  const target = async (session: string) => {
    const saved = binding(session)
    if (!saved) throw new Error('Choose an SSH workspace first')
    const host = (await store()).getHost(saved.id)
    if (!host || identity(host) !== saved.identity) throw new Error('SSH target changed. Start a new task.')
    return { ...saved, label: host.username + '@' + host.host + ':' + host.port }
  }
  async function verified(session: string, signal?: AbortSignal, approved?: Binding) {
    const expected = await target(session)
    if (approved && (expected.identity !== approved.identity || expected.cwd !== approved.cwd)) throw new Error('SSH target changed')
    const ssh = await open(expected.id, signal, expected.cwd)
    try {
      const current = await target(session)
      if (ssh.identity !== expected.identity || current.identity !== expected.identity || ssh.cwd !== expected.cwd) throw new Error('SSH directory changed')
      return ssh
    } catch (err) {
      ssh.close()
      throw err
    }
  }
  return {
    binding,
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
      const value = JSON.stringify({ id, identity: ssh.identity, cwd })
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
      const key = Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('')
      const path = sshRoot + key + '/' + (cwd.split('/').pop() || 'root')
      await ensureDirectory(path)
      signal?.throwIfAborted()
      localStorage.setItem(bindingKey(path), value)
      return path
    },
    // Upstream may recycle a blank session id when switching presets. Started tasks never change targets.
    finishDraft(session: string, keep: boolean) {
      const selected = binding(session)
      if (!selected?.draft) return
      if (keep) localStorage.setItem(bindingKey(session), JSON.stringify({ ...selected, draft: false }))
      else localStorage.removeItem(bindingKey(session))
    },
    async terminal(session: string, container: HTMLElement, signal: AbortSignal) {
      const ssh = await verified(session, signal)
      try { await displayTerminal(container, ssh.terminal, signal) } finally { ssh.close() }
    },
    target,
    async check(id: string, signal?: AbortSignal) {
      const ssh = await open(id, signal)
      ssh.close()
      return ssh.cwd
    },
    async bind(session: string, id: string, signal?: AbortSignal, draft = false) {
      if (binding(session)) throw new Error('SSH workspace is already assigned')
      const ssh = await open(id, signal)
      try {
        const host = (await store()).getHost(id)
        if (!host?.hostKeyFingerprint || binding(session)) throw new Error('SSH target changed')
        signal?.throwIfAborted()
        const value: Binding = { id, identity: identity(host), cwd: ssh.cwd, draft }
        localStorage.setItem(bindingKey(session), JSON.stringify(value))
        return value
      } finally { ssh.close() }
    },
    async run(session: string, command: string, signal?: AbortSignal, approved?: Binding) {
      const ssh = await verified(session, signal, approved)
      try {
        return await ssh.exec(command)
      } finally { ssh.close() }
    },
  }
}
