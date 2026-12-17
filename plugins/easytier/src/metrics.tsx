import { Button, IconRefreshOutlineRegular, IconWifiOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useEffect, useState } from 'react'
import { formatByteSize } from '../../../src/worker/vm/fetch-progress.ts'
import { NetworkStatus, type MeshRowProps } from '../../browser-workspace/src/networks.tsx'
import { desc, note, row, zh } from '../../browser-workspace/src/settings-ui.tsx'

type Props = MeshRowProps<'easytier'>

const text = zh ? {
  link: '链路延迟', exit: '出口延迟', down: '下行', up: '上行', total: '本次累计',
  offline: 'EasyTier 未连接', waiting: '正在连接 EasyTier…', missing: '未设置出口节点', noRoute: '找不到出口节点',
  retry: '重新检测', checking: '检测中…', ok: '出口可用', dns: 'DNS 失败', http: 'HTTP 失败', failed: '出口检测失败',
  probe: '每 30 秒通过 EasyTier 查询 example.com 并访问 1.1.1.1',
} : {
  link: 'Link latency', exit: 'Exit latency', down: 'Download', up: 'Upload', total: 'Session',
  offline: 'EasyTier disconnected', waiting: 'Connecting to EasyTier…', missing: 'No exit configured', noRoute: 'No route to exit',
  retry: 'Test again', checking: 'Testing…', ok: 'Exit available', dns: 'DNS failed', http: 'HTTP failed', failed: 'Exit test failed',
  probe: 'DNS for example.com and HTTP to 1.1.1.1 via EasyTier every 30s',
}

const latency = (ms: number) => ms < 0.1 ? '<0.1 ms' : `${ms.toFixed(ms < 10 ? 1 : 0)} ms`

// Only poll mounted, visible settings. Never overlap requests or retain a stale rate after resuming.
function usePoll<T>(read: () => Promise<T | null>, interval: number) {
  const [refresh, setRefresh] = useState(0)
  const [sample, setSample] = useState<{ current: T | null; previous?: T | null }>()
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    let generation = 0
    async function poll(id: number) {
      const current = await read().catch(() => null)
      if (id !== generation) return
      setSample(last => ({ current, previous: last?.current }))
      timer = setTimeout(() => void poll(id), current ? interval : 2000)
    }
    function restart() {
      generation++
      clearTimeout(timer)
      setSample(undefined)
      if (!document.hidden) void poll(generation)
    }
    restart()
    document.addEventListener('visibilitychange', restart)
    return () => {
      generation++
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', restart)
    }
  }, [read, interval, refresh])
  return { ...sample, refresh: () => setRefresh(n => n + 1) }
}

export function LinkStats({ client, isEgress }: Pick<Props, 'client' | 'isEgress'>) {
  const { current, previous } = usePoll(client.getMetrics, isEgress ? 1000 : 5000)
  if (!current) return null
  const rates = isEgress && current.exitIp && previous && current.sampledAt > previous.sampledAt
  return <span style={{ display: 'contents', fontVariantNumeric: 'tabular-nums' }}>
    {current.linkLatencyMs != null && <Tooltip label={zh ? '直连链路的最低往返延迟' : 'Lowest direct peer RTT'} portal>
      <span aria-label={text.link} style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
        <IconWifiOutlineRegular size={14} />{latency(current.linkLatencyMs)}
      </span>
    </Tooltip>}
    {rates && <span style={{ display: 'inline-flex', gap: 12, flexWrap: 'wrap' }}>{(['rxBytes', 'txBytes'] as const).map(field => {
      const label = field === 'rxBytes' ? text.down : text.up
      const rate = (current[field] - previous[field]) * 1000 / (current.sampledAt - previous.sampledAt)
      return <Tooltip key={field} label={`${label} · ${text.total} ${formatByteSize(current[field])}`} portal>
        <span aria-label={label}>{field === 'rxBytes' ? '↓' : '↑'} {formatByteSize(Math.max(0, Math.round(rate)))}/s</span>
      </Tooltip>
    })}</span>}
  </span>
}

function ExitCheck({ client, configured }: Pick<Props, 'client'> & { configured: string }) {
  const { current, refresh } = usePoll(client.checkExit, 30_000)
  const result = current === undefined ? 'checking' : current?.result ?? 'noRoute'
  return <>
    <Tooltip label={text.probe} portal>
      <span style={{ display: 'flex' }}>
        <NetworkStatus state={result === 'checking' ? 'idle' : result === 'ok' ? 'success' : 'error'} label={text[result]} />
      </span>
    </Tooltip>
    <span style={{ ...note(false), marginRight: 'auto', overflowWrap: 'anywhere' }}>{current?.exitIp ?? configured}</span>
    {current?.latencyMs != null && <span aria-label={text.exit} style={note(false)}>{text.exit} {latency(current.latencyMs)}</span>}
    <Tooltip label={text.retry} portal>
      <Button size="sm" style={{ padding: 6, color: desc.color }} disabled={current === undefined} aria-label={text.retry} onClick={refresh}>
        <IconRefreshOutlineRegular size={16} />
      </Button>
    </Tooltip>
  </>
}

export function EasyTierExitRow({ client, status }: Props) {
  const exits = status?.config.exitNodes?.join(', ')
  const connected = status?.running && status.ipv4 && status.peerCount
  const hint = !status?.running ? text.offline : connected ? text.missing : text.waiting
  return <section aria-label={zh ? 'EasyTier 出口' : 'EasyTier exit'} style={{ ...row, border: 0, padding: '12px 0', gap: '6px 10px', boxSizing: 'border-box', minHeight: 52 }}>
    {connected && exits
      ? <ExitCheck key={status.ipv4 + exits} client={client} configured={exits} />
      : <NetworkStatus state="warn" label={hint} />}
  </section>
}
