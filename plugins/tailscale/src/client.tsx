import type { Context } from '@deepseek-ai/cordis'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useEffect, useState } from 'react'
import type { TailscalePeerInfo as TailscalePeer, TailscaleStatus } from '../../../src/worker/tailscale/protocol.ts'
import { meshPlugins, NetworkStatus, type MeshRowProps, type PeerProps } from '../../browser-workspace/src/networks.tsx'
import { zh, desc, title, note, row, Row, useAction, field, selectStyle, signInLinkStyle } from '../../browser-workspace/src/settings-ui.tsx'
import { createTailscaleNode } from './node.ts'

const T = zh
  ? {
      working: '处理中…',
      tsTitle: 'Tailscale',
      tsDesc: '通过 SSH 或沙箱访问 tailnet 设备',
      tsLoadingWasm: '正在加载 Tailscale…',
      tsConnect: '连接 Tailscale',
      tsSignIn: '登录',
      tsLogout: '退出登录',
      tsAuthKeyLabel: '预授权密钥',
      tsControlLabel: '控制服务器地址',
      tsOpenLogin: '打开 Tailscale 授权页',
      tsExitTitle: '出口节点',
      tsExitOffline: 'Tailscale 未连接',
      tsExitNoneAvailable: '暂无在线出口节点',
      tsExitNone: '未选择出口节点',
      tsLocked: '另一个标签页已占用 Tailscale 节点，请关闭其他标签页后重试。',
      tailnetPeersTitle: 'Tailnet 在线节点',
      tailnetPeersDesc: '从当前 Tailscale 网络快速添加 SSH 节点。',
      quickAdd: '添加',
    }
  : {
      working: 'Working…',
      tsTitle: 'Tailscale',
      tsDesc: 'Reach tailnet devices over SSH or from the sandbox.',
      tsLoadingWasm: 'Loading Tailscale…',
      tsConnect: 'Connect Tailscale',
      tsSignIn: 'Sign in',
      tsLogout: 'Log out',
      tsAuthKeyLabel: 'Auth key',
      tsControlLabel: 'Control server URL',
      tsOpenLogin: 'Open Tailscale login',
      tsExitTitle: 'Exit Node',
      tsExitOffline: 'Tailscale disconnected',
      tsExitNoneAvailable: 'No exit nodes online',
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
  return (ts?.netMap?.peers ?? []).filter(p => p.id === selected || (p.exitNodeOption && p.online !== false))
}
const peerLabel = (peer: TailscalePeer): string => `${peer.name || peer.hostName} (${peer.addresses[0] ?? peer.id})`

function TailscaleExitNodeRow({ client, status: ts, setStatus: setTs }: MeshRowProps<'tailscale'>) {
  const { message, busy, run } = useAction()
  const exitNodes = tsExitNodes(ts)
  const id = ts?.config.exitNodeId ?? ''
  const selected = exitNodes.find(p => p.id === id)
  const offline = selected?.online === false
  const unavailable = id && !selected?.exitNodeOption
  return (
    <div style={{ ...row, padding: '12px 0', border: 0, boxSizing: 'border-box', minHeight: 52 }}>
      {!tsRunning(ts) || (!id && !exitNodes.length)
        ? <NetworkStatus state="warn" label={tsRunning(ts) ? T.tsExitNoneAvailable : T.tsExitOffline} />
        : <>
          {offline ? <NetworkStatus state="error" label={zh ? '出口离线' : 'Exit offline'} />
            : unavailable ? <NetworkStatus state="error" label={zh ? '出口不可用' : 'Exit unavailable'} />
            : selected?.online ? <NetworkStatus state="success" label={zh ? '出口在线' : 'Exit online'} />
            : id ? <NetworkStatus state="idle" label={zh ? '状态未知' : 'Status unknown'} />
            : <span style={title}>{T.tsExitTitle}</span>}
          <select aria-label={T.tsExitTitle} value={id} disabled={busy} style={{ ...selectStyle, marginLeft: 'auto', maxWidth: '100%' }}
            onChange={e => {
              const exitNodeId = e.currentTarget.value
              run(async () => { setTs(await client.setPrefs({ exitNodeId, routeAll: Boolean(exitNodeId) })) })
            }}>
            <option value="">{T.tsExitNone}</option>
            {id && !selected && <option value={id} disabled>{id}</option>}
            {exitNodes.map(peer => <option key={peer.id} value={peer.id} disabled={!peer.exitNodeOption || peer.online === false}>{peerLabel(peer)}</option>)}
          </select>
        </>}
      {message && <div role="alert" style={note(message.error)}>{message.text}</div>}
    </div>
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
  const peers = status?.netMap?.peers ?? []
  const online = peers.filter(p => p.online).length
  const known = peers.every(p => p.online !== undefined)
  const count = known ? (zh ? `${online} 台在线` : `${online} online`) : (zh ? `${peers.length} 台设备` : `${peers.length} peers`)
  const summary = isLocked
    ? T.tsLocked
    : isRunning && status?.netMap?.self.addresses.length
      ? <span title={status.netMap.self.name}>{status.netMap.self.addresses[0]} · {count}</span>
      : status?.phase === 'loading-wasm'
        ? T.tsLoadingWasm
        : status?.error
          ? status.error
          : status && status.ipnState !== 'NoState'
            ? `${T.tsDesc} · ${status.ipnState}`
            : T.tsDesc

  return (
    <Row compact heading={T.tsTitle} description={summary} message={message} last={last}>
      {isRunning ? (
        <Button variant="outline" disabled={busy} onClick={() => {
          run(async () => { await ts.logout() })
        }}>{busy ? T.working : T.tsLogout}</Button>
      ) : status?.ipnState === 'NeedsLogin' ? (
        <Button variant="primary" disabled={busy} onClick={() => {
          run(async () => { await ts.login() })
        }}>{busy ? T.working : T.tsSignIn}</Button>
      ) : (
        <Button aria-label={T.tsConnect} variant="outline" disabled={busy || isLocked} onClick={() => {
          run(async () => {
            const next = await ts.start({
              ...(authKey.trim() ? { authKey: authKey.trim() } : {}),
              ...(controlURL.trim() ? { controlURL: controlURL.trim() } : {}),
            })
            setStatus(next)
            if (!authKey.trim() && next.ipnState === 'NeedsLogin') await ts.login()
          })
        }}>{busy ? T.working : zh ? '连接' : 'Connect'}</Button>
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
