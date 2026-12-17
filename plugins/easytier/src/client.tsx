import type { Context } from '@deepseek-ai/cordis'
import { Button, IconCheckOutlineRegular, IconCopyOutlineRegular, Input, Modal, Tooltip, useClipboardCopy } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useEffect, useState } from 'react'
import { DEFAULT_EASYTIER_RELAY, type EasyTierStatus } from '../../../src/worker/easytier/protocol.ts'
import { meshPlugins, type MeshRowProps } from '../../browser-workspace/src/networks.tsx'
import { zh, desc, note, Row, useAction, plainInput, field } from '../../browser-workspace/src/settings-ui.tsx'
import { createEasyTierNode } from './node.ts'
import { EasyTierExitRow, LinkStats } from './metrics.tsx'

const T = zh
  ? {
      cancel: '取消', copied: '已复制', close: '关闭', working: '处理中…',
      etTitle: 'EasyTier',
      etDesc: '通过共享网络连接 Linux 沙箱',
      etLoadingWasm: '正在加载 EasyTier…',
      etStarting: '正在连接 EasyTier 节点…',
      etUnsupported: '当前浏览器不支持 WebAssembly JSPI，无法运行 EasyTier（需 Chrome / Edge 137+ 或 Firefox 153+）。',
      etLocked: '另一个标签页已占用 EasyTier 节点，请关闭其他标签页后重试。',
      etConnect: '连接 EasyTier',
      etDisconnect: '断开连接',
      etNetworkLabel: '网络名称（必填）',
      etSecretLabel: '网络密钥',
      etPeerLabel: 'WebSocket 节点地址',
      etAdvanced: 'EasyTier 高级设置',
      etWaiting: '正在连接中继…',
      etRetry: '中继连接失败，正在重试。请检查节点地址和 WSS 证书。',
      etDhcp: '中继已连接，正在获取虚拟 IPv4…',
      etNotice: '同网设备可访问沙箱监听的服务，请单独设置密钥。',
      etRelay: '中继地址',
      etCopyRelay: '复制中继地址',
      etIpv4Label: '虚拟 IPv4 / CIDR',
      etExitLabel: '出口节点 IPv4',
    }
  : {
      cancel: 'Cancel', copied: 'Copied', close: 'Close', working: 'Working…',
      etTitle: 'EasyTier',
      etDesc: 'Connect the sandbox to a private network.',
      etLoadingWasm: 'Loading EasyTier…',
      etStarting: 'Connecting to EasyTier…',
      etUnsupported: 'This browser does not support WebAssembly JSPI, which EasyTier requires (Chrome / Edge 137+ or Firefox 153+).',
      etLocked: 'EasyTier is active in another browser tab. Close the other tab to connect here.',
      etConnect: 'Connect EasyTier',
      etDisconnect: 'Disconnect',
      etNetworkLabel: 'Network name (required)',
      etSecretLabel: 'Network secret',
      etPeerLabel: 'WebSocket peers',
      etAdvanced: 'EasyTier advanced settings',
      etWaiting: 'Connecting to relay…',
      etRetry: 'Retrying relay connection. Check the address and WSS certificate.',
      etDhcp: 'Relay connected. Waiting for a virtual IPv4 address…',
      etNotice: 'Peers can reach services listening on the sandbox network interface. Use a unique network secret.',
      etRelay: 'Relay',
      etCopyRelay: 'Copy relay address',
      etIpv4Label: 'Virtual IPv4 / CIDR',
      etExitLabel: 'Exit node IPv4',
    }

function easyTierSummary(status: EasyTierStatus | null): string {
  switch (status?.phase) {
    case 'unsupported': return T.etUnsupported
    case 'locked-by-other-tab': return T.etLocked
    case 'loading-wasm': return T.etLoadingWasm
    case 'starting': return T.etStarting
    case 'running':
      if (!status.peerCount) return status.error ? T.etRetry : T.etWaiting
      return status.ipv4 || T.etDhcp
    default: return status?.error || T.etDesc
  }
}

function EasyTierRow(props: MeshRowProps<'easytier'>) {
  const { client: et, status, setStatus, last } = props
  const [editing, setEditing] = useState(false)
  const [networkName, setNetworkName] = useState('')
  const [networkSecret, setNetworkSecret] = useState('')
  const [peers, setPeers] = useState('')
  const [ipv4, setIpv4] = useState('')
  const [exitNodes, setExitNodes] = useState('')
  const { message, busy, run } = useAction()

  // Fill the form once from the stored config; later status events must not overwrite edits.
  const [filled, setFilled] = useState(false)
  useEffect(() => {
    if (filled || status === null) return
    setFilled(true)
    const c = status.config
    if (c.networkName) setNetworkName(c.networkName)
    if (c.networkSecret) setNetworkSecret(c.networkSecret)
    if (c.peers?.length) setPeers(c.peers.join(', '))
    if (c.ipv4) setIpv4(c.ipv4)
    if (c.exitNodes?.length) setExitNodes(c.exitNodes.join(', '))
  }, [status, filled])

  const isRunning = status?.running === true
  const isUnsupported = status?.phase === 'unsupported'
  const isLocked = status?.phase === 'locked-by-other-tab'
  const customPeers = peers.split(/[\s,]+/).filter(Boolean)
  const relay = customPeers.join(', ') || DEFAULT_EASYTIER_RELAY
  const { copied, onCopy } = useClipboardCopy(relay)
  const copyLabel = copied ? T.copied : T.etCopyRelay
  const copyRelay = <Tooltip label={copyLabel} portal>
    <Button size="sm" style={{ padding: 6 }} aria-label={copyLabel} onClick={onCopy}>
      {copied ? <IconCheckOutlineRegular size={16} /> : <IconCopyOutlineRegular size={16} />}
    </Button>
  </Tooltip>
  const needsSecret = !customPeers.length || customPeers.includes(DEFAULT_EASYTIER_RELAY)
  const canConnect = !busy && !isUnsupported && !isLocked && networkName.trim() !== ''
    && (!needsSecret || networkSecret.trim() !== '')

  const connected = isRunning && status.peerCount > 0 && status.ipv4
  const summary = connected ? <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '4px 12px' }}>
    {status.ipv4}
    <LinkStats key={status.ipv4} client={et} isEgress={props.isEgress} />
  </div> : easyTierSummary(status)

  return (
    <Row compact heading={T.etTitle} description={summary} message={editing ? null : message} last={last}>
      {isRunning && copyRelay}
      {isRunning ? (
        <Button variant="outline" disabled={busy} onClick={() => {
          run(async () => { setStatus(await et.stop()) })
        }}>{busy ? T.working : T.etDisconnect}</Button>
      ) : (
        <Button variant="outline" aria-label={T.etConnect} disabled={busy || isUnsupported || isLocked}
          onClick={() => setEditing(true)}>{zh ? '连接' : 'Connect'}</Button>
      )}
      <Modal open={editing && !isRunning} title={T.etConnect} closeLabel={T.close} onClose={() => setEditing(false)}
        className="network-editor" contentClassName="network-editor-content"
        footer={<>
          <Button variant="outline" onClick={() => setEditing(false)}>{busy ? T.close : T.cancel}</Button>
          <Button variant="primary" disabled={!canConnect} onClick={() => run(async () => {
            const next = await et.start({
              networkName: networkName.trim(), networkSecret,
              peers: customPeers,
              ipv4: ipv4.trim(), exitNodes: exitNodes.split(/[\s,]+/).filter(Boolean),
              encryption: true,
            })
            setStatus(next)
            if (next.running) setEditing(false)
          })}>{busy ? T.working : T.etConnect}</Button>
        </>}>
        <style>{'.network-editor[role=dialog]{max-height:100%}.network-editor .network-editor-content{min-height:0;overflow:auto}'}</style>
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr)', gap: 12 }}>
          <label style={field}>{T.etNetworkLabel}
            <Input data-modal-autofocus {...plainInput} value={networkName} onChange={e => setNetworkName(e.currentTarget.value)} />
          </label>
          <label style={field}>{T.etSecretLabel}{needsSecret && (zh ? '（必填）' : ' (required)')}
            <Input {...plainInput} type="password" value={networkSecret} onChange={e => setNetworkSecret(e.currentTarget.value)} />
          </label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ ...desc, flex: '1 1 210px', overflowWrap: 'anywhere' }}>
              {T.etRelay}<br /><code>{relay}</code>
            </div>
            {copyRelay}
          </div>
          <div style={desc}>{T.etNotice}</div>
          <details open={Boolean(status?.config.peers?.length || status?.config.ipv4 || status?.config.exitNodes?.length)}>
            <summary style={{ cursor: 'pointer' }}>{T.etAdvanced}</summary>
            <div style={{ display: 'grid', gap: 10, marginTop: 12 }}>
              <label style={field}>{T.etPeerLabel}
                <Input {...plainInput} inputMode="url" value={peers} placeholder={DEFAULT_EASYTIER_RELAY} onChange={e => setPeers(e.currentTarget.value)} />
              </label>
              <div style={desc}>{zh ? '留空使用默认中继，多个自定义地址用逗号分隔。' : 'Leave blank for the default relay or separate custom addresses with commas.'}</div>
              <label style={field}>{T.etIpv4Label}
                <Input {...plainInput} value={ipv4} placeholder={zh ? '留空使用 DHCP' : 'Leave blank for DHCP'} onChange={e => setIpv4(e.currentTarget.value)} />
              </label>
              <label style={field}>{T.etExitLabel}
                <Input {...plainInput} value={exitNodes} placeholder="10.144.144.1" onChange={e => setExitNodes(e.currentTarget.value)} />
              </label>
            </div>
          </details>
          {(message || status?.error) && <div role="alert" style={note(true)}>{message?.text ?? status?.error}</div>}
        </div>
      </Modal>
    </Row>
  )
}

export function apply(ctx: Context) {
  const host = meshPlugins()
  if (!host) return
  ctx.effect(() => {
    const node = createEasyTierNode(host.workerUrl('easytier'), host.setEasyTierPort)
    return host.register('easytier', Object.assign(node, { Row: EasyTierRow, ExitRow: EasyTierExitRow }))
  }, 'EasyTier')
}
