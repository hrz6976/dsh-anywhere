import type { Context } from '@deepseek-ai/cordis'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useEffect, useState } from 'react'
import type { TailscalePeerInfo as TailscalePeer, TailscaleStatus } from '../../../src/worker/tailscale/protocol.ts'
import { meshPlugins, type MeshRowProps, type PeerProps } from '../../browser-workspace/src/networks.tsx'
import { zh, desc, title, note, Row, useAction, field, selectStyle, signInLinkStyle } from '../../browser-workspace/src/settings-ui.tsx'
import { createTailscaleNode } from './node.ts'

const T = zh
  ? {
      working: '处理中…',
      tsTitle: 'Tailscale',
      tsDesc: '使用 MagicDNS 名称或 100.x 地址，通过 SSH 或本地沙箱访问 tailnet 设备。',
      tsLoadingWasm: '正在加载 Tailscale…',
      tsConnect: '连接 Tailscale',
      tsSignIn: '登录',
      tsLogout: '退出登录',
      tsAuthKeyLabel: '预授权密钥',
      tsControlLabel: '控制服务器地址',
      tsOpenLogin: '打开 Tailscale 授权页',
      tsExitTitle: 'Exit Node',
      tsExitDesc: '公网流量从所选的 tailnet 设备出去。',
      tsExitOffline: '在下方「组网」中连接 Tailscale 后选择。',
      tsExitNoneAvailable: '当前 tailnet 没有在线的 Exit Node。在一台设备上运行 tailscale set --advertise-exit-node，并在 Tailscale 管理后台批准。',
      tsExitNone: '未选择出口节点',
      tsLocked: '另一个标签页已占用 Tailscale 节点，请关闭其他标签页后重试。',
      tailnetPeersTitle: 'Tailnet 在线节点',
      tailnetPeersDesc: '从当前 Tailscale 网络快速添加 SSH 节点。',
      quickAdd: '添加',
    }
  : {
      working: 'Working…',
      tsTitle: 'Tailscale',
      tsDesc: 'Use MagicDNS names or 100.x addresses to reach tailnet devices from SSH or the local sandbox.',
      tsLoadingWasm: 'Loading Tailscale…',
      tsConnect: 'Connect Tailscale',
      tsSignIn: 'Sign in',
      tsLogout: 'Log out',
      tsAuthKeyLabel: 'Auth key',
      tsControlLabel: 'Control server URL',
      tsOpenLogin: 'Open Tailscale login',
      tsExitTitle: 'Exit Node',
      tsExitDesc: 'Public traffic leaves through the selected tailnet device.',
      tsExitOffline: 'Connect Tailscale under Private networks below, then pick one.',
      tsExitNoneAvailable: 'No Exit Node is online in this tailnet. Run tailscale set --advertise-exit-node on a device and approve it in the Tailscale admin console.',
      tsExitNone: 'No exit node',
      tsLocked: 'Tailscale is active in another browser tab. Close the other tab to connect here.',
      tailnetPeersTitle: 'Tailnet peers',
      tailnetPeersDesc: 'Quick-add a peer from your connected Tailscale network.',
      quickAdd: 'Add',
    }

const tsRunning = (ts: TailscaleStatus | null): boolean => ts?.ipnState === 'Running'
/** Exit Nodes worth offering: online ones, plus the selected one so it never silently disappears. */
const tsExitNodes = (ts: TailscaleStatus | null): TailscalePeer[] => {
  const selected = ts?.config.exitNodeId ?? ''
  return (ts?.netMap?.peers ?? []).filter(p => p.exitNodeOption && (p.online !== false || p.id === selected))
}
const peerLabel = (peer: TailscalePeer): string => `${peer.name || peer.hostName} (${peer.addresses[0] ?? peer.id})`

function TailscaleExitNodeRow({ client, status: ts, setStatus: setTs }: MeshRowProps<'tailscale'>) {
  const { message, busy, run } = useAction()
  const exitNodes = tsExitNodes(ts)
  const description = !tsRunning(ts) ? T.tsExitOffline : exitNodes.length === 0 ? T.tsExitNoneAvailable : T.tsExitDesc
  return (
    <Row heading={T.tsExitTitle} description={description} message={message}>
      {tsRunning(ts) && exitNodes.length > 0 ? (
        <select aria-label={T.tsExitTitle} value={ts?.config.exitNodeId ?? ''} disabled={busy} style={selectStyle}
          onChange={(e) => {
            const id = e.currentTarget.value
            run(async () => { setTs(await client.setPrefs({ exitNodeId: id, routeAll: id !== '' })) })
          }}>
          <option value="">{T.tsExitNone}</option>
          {exitNodes.map(peer => <option key={peer.id} value={peer.id}>{peerLabel(peer)}</option>)}
        </select>
      ) : null}
    </Row>
  )
}

// ── Network → Private networks ─────────────────────────────────────────
function TailscaleRow({ client: ts, status, setStatus, last }: MeshRowProps<'tailscale'>) {
  const [authKey, setAuthKey] = useState('')
  const [controlURL, setControlURL] = useState('')
  const { message, busy, run } = useAction()
  const savedControlURL = status?.config.controlURL
  useEffect(() => { if (savedControlURL) setControlURL(savedControlURL) }, [savedControlURL])

  const isRunning = tsRunning(status)
  const isLocked = status?.phase === 'locked-by-other-tab'
  const summary = isLocked
    ? T.tsLocked
    : status?.netMap?.self.addresses.length
      ? `${status.netMap.self.name || 'tailscale'} · ${status.netMap.self.addresses[0]}`
      : status?.phase === 'loading-wasm'
        ? T.tsLoadingWasm
        : status?.error
          ? status.error
          : status && status.ipnState !== 'NoState'
            ? `${T.tsDesc} · ${status.ipnState}`
            : T.tsDesc

  return (
    <Row heading={T.tsTitle} description={summary} message={message} last={last}>
      {isRunning ? (
        <Button variant="outline" disabled={busy} onClick={() => {
          run(async () => { await ts.logout() })
        }}>{busy ? T.working : T.tsLogout}</Button>
      ) : status?.ipnState === 'NeedsLogin' ? (
        <Button variant="primary" disabled={busy} onClick={() => {
          run(async () => { await ts.login() })
        }}>{busy ? T.working : T.tsSignIn}</Button>
      ) : (
        <Button variant="primary" disabled={busy || isLocked} onClick={() => {
          run(async () => {
            const next = await ts.start({
              ...(authKey.trim() ? { authKey: authKey.trim() } : {}),
              ...(controlURL.trim() ? { controlURL: controlURL.trim() } : {}),
            })
            setStatus(next)
            if (!authKey.trim() && next.ipnState === 'NeedsLogin') await ts.login()
          })
        }}>{busy ? T.working : T.tsConnect}</Button>
      )}
      {!isRunning ? (
        <div style={{ flex: '1 1 100%', display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 460 }}>
          {status?.ipnState !== 'NeedsLogin' && !isLocked && <details style={note(false)}>
            <summary style={{ cursor: 'pointer' }}>{zh ? 'Tailscale 高级设置' : 'Advanced Tailscale settings'}</summary>
            <div style={{ display: 'grid', gap: 10, marginTop: 10 }}>
              <label style={field}>{T.tsAuthKeyLabel}
                <Input type="password" autoCapitalize="off" autoCorrect="off" spellCheck={false}
                  value={authKey} placeholder="tskey-auth-…" onChange={e => setAuthKey(e.currentTarget.value)} />
              </label>
              <label style={field}>{T.tsControlLabel}
                <Input type="url" inputMode="url" autoCapitalize="off" autoCorrect="off" spellCheck={false}
                  value={controlURL} placeholder={zh ? '默认使用 Tailscale 官方服务' : 'Tailscale by default'}
                  onChange={e => setControlURL(e.currentTarget.value)} />
              </label>
            </div>
          </details>}
          {status?.authUrl ? (
            <div>
              <a href={status.authUrl} target="_blank" rel="noopener noreferrer" style={signInLinkStyle}>
                {T.tsOpenLogin} ↗
              </a>
            </div>
          ) : null}
        </div>
      ) : null}
    </Row>
  )
}

function TailscalePeers({ peers, add }: PeerProps) {
  return (
    <Row heading={T.tailnetPeersTitle} description={T.tailnetPeersDesc} last>
      <div style={{ flex: '1 1 100%', display: 'flex', flexDirection: 'column', gap: 6 }}>
        {peers.map(p => (
          <div key={p.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 10px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)' }}>
            <div style={{ minWidth: 0 }}>
              <div style={title}>{p.hostName || p.name} {p.tailscaleSSHEnabled ? '· Tailscale SSH' : ''}</div>
              <div style={desc}>{p.name} · {p.addresses[0] ?? ''}</div>
            </div>
            <Button variant="outline" onClick={() => {
              add({
                label: p.hostName || p.name,
                transport: 'tailscale',
                host: p.name.replace(/\.$/, '') || p.addresses[0] || '',
                authMethod: p.tailscaleSSHEnabled ? 'tailscale' : 'privateKey',
              })
            }}>{T.quickAdd}</Button>
          </div>
        ))}
      </div>
    </Row>
  )
}

export function apply(ctx: Context) {
  const host = meshPlugins()
  if (!host) return
  ctx.effect(() => {
    const node = createTailscaleNode(host.workerUrl('tailscale'), host.setTailscalePort)
    return host.register('tailscale', Object.assign(node, {
      Row: TailscaleRow, ExitRow: TailscaleExitNodeRow, Peers: TailscalePeers,
    }))
  }, 'Tailscale')
}
