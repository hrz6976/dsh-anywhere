/**
 * Client face of `@dsh-browser/browser-workspace`: dsh-browser's browser-only features rendered
 * through the upstream UI's own slots and primitives, so they look and behave like the rest of
 * Settings instead of floating over the app.
 *
 * - Settings: Network manages egress and private networks. Hosts manages SSH and local Linux.
 *   Data hosts the upstream chat preferences alongside workspace transfer and browser storage.
 *   The browser build and update action sit beside the version in General.
 * - Overlay: when a sign-in redirect lands on a loopback address nothing listens on (GitHub Pages,
 *   Home Screen app), a native modal asks for that address and finishes the sign-in.
 *
 * Talks to the page API the dsh-browser bootstrap installs as `window.__DSH_BROWSER__`.
 */
import { DEFAULT_EASYTIER_RELAY } from '../../../src/worker/easytier/protocol.ts'
import { IOS_APP } from '../../../src/shared/protocol.ts'
import { isSshWorkspace } from '../../../src/shared/ssh-workspace.ts'
import { ConnectInstance } from './instances.tsx'
import { feedback, hapticsEnabled, hasNative, setHaptics } from './native.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AppUpdates } from '../../../src/page/app-updates.ts'
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { UseSessionStatus } from '@deepseek-ai/dsh-client-ui-session-status/client'
import { Button, IconCheckOutlineRegular, IconCopyOutlineRegular, Tooltip, useClipboardCopy, IconTerminalOutlineRegular, IconWindowOutlineRegular, IconDownloadOutlineRegular, IconRefreshOutlineRegular, IconGlobeOutlineMedium, IconDatabaseOutlineMedium, IconTerminalOutlineMedium, IconUploadOutlineRegular, Input, Menu, Modal, SegmentedControl, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { createContext, useContext, useCallback, type ComponentType, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'

interface StorageStatus { backend: 'opfs'; usage: { files: number; directories: number; bytes: number } | null; persisted: boolean | null }
interface VmStatus {
  support: { ok: boolean; problems: string[] }
  running: boolean
  bootMs: number | null
}
interface TailscalePeer {
  id: string
  name: string
  hostName: string
  addresses: readonly string[]
  online?: boolean
  tailscaleSSHEnabled: boolean
  exitNodeOption: boolean
  exitNodeActive: boolean
}
interface TailscaleStatus {
  phase: 'idle' | 'loading-wasm' | 'locked-by-other-tab' | 'running' | 'error'
  ipnState: string
  netMap: {
    self: { name: string; addresses: readonly string[] }
    peers: readonly TailscalePeer[]
    lockedOut: boolean
  } | null
  authUrl: string | null
  config: {
    controlURL?: string
    exitNodeId?: string
    routeAll?: boolean
  }
  error: string | null
}
interface EasyTierNodeConfig {
  networkName?: string
  networkSecret?: string
  peers?: readonly string[]
  ipv4?: string
  exitNodes?: readonly string[]
  hostname?: string
  encryption?: boolean
}
interface EasyTierStatus {
  phase: 'idle' | 'loading-wasm' | 'unsupported' | 'locked-by-other-tab' | 'starting' | 'running' | 'error'
  running: boolean
  connections: number
  peerCount: number
  ipv4: string | null
  config: EasyTierNodeConfig
  error: string | null
}
type RemoteTransportKind = 'auto' | 'tailscale' | 'easytier'
type RemoteAuthMethod = 'tailscale' | 'password' | 'privateKey'
interface RemoteHostConfig {
  id: string
  label: string
  transport: RemoteTransportKind
  host: string
  port: number
  username: string
  authMethod: RemoteAuthMethod
  workingDirectory?: string
  hostKeyType?: string
  hostKeyFingerprint?: string
}
interface RemoteHostSecret {
  password?: string
  privateKeyPem?: string
  passphrase?: string
}
interface AssetEvent { event: 'vm-asset'; asset: 'kernel' | 'alpine'; state: 'cached' | 'loading' | 'failed' | 'ready'; loaded: number; total: number }
interface SignInEvent { event: 'account-sign-in-started'; callbackOrigin: string; rewritten: boolean }
type NetworkBackendKind = 'wisp' | 'tailscale' | 'easytier'
interface HostPreferencesStatus {
  networkError: string | null
  networkBackend: NetworkBackendKind
  wispUrl: string | null
  effectiveWispUrl: string
  defaultWispUrl: string
}
interface BrowserApi {
  updates: AppUpdates
  getPreferences(): Promise<HostPreferencesStatus>
  setPreferences(patch: { networkBackend?: NetworkBackendKind; wispUrl?: string | null }): Promise<HostPreferencesStatus>
  storageStatus(): Promise<StorageStatus>
  vmStatus(): Promise<VmStatus>
  vmDownloadSize(): Promise<number>
  prepareVmAssets(): Promise<void>
  tailscale?: {
    getStatus(): Promise<TailscaleStatus>
    start(cfg?: { controlURL?: string; authKey?: string; hostname?: string }): Promise<TailscaleStatus>
    login(): Promise<{ ok: true }>
    logout(): Promise<{ ok: true }>
    setPrefs(prefs: { exitNodeId?: string; routeAll?: boolean }): Promise<TailscaleStatus>
    onEvent(listener: (evt: { event: string; status?: TailscaleStatus }) => void): () => void
  }
  easytier?: {
    getStatus(): Promise<EasyTierStatus>
    start(cfg?: EasyTierNodeConfig): Promise<EasyTierStatus>
    stop(): Promise<EasyTierStatus>
    setConfig(patch: Partial<EasyTierNodeConfig>): Promise<EasyTierStatus>
    onEvent(listener: (evt: { event: string; status?: EasyTierStatus }) => void): () => void
  }
  remoteHosts?: ReturnType<typeof import('../../../src/page/ssh.ts').sshWorkspaces> & {
    list(): Promise<RemoteHostConfig[]>
    save(host: RemoteHostConfig, secret?: RemoteHostSecret, persist?: boolean): Promise<RemoteHostConfig>
    delete(hostId: string): Promise<{ deleted: true }>
    credentialScope(hostId: string): Promise<'browser' | 'tab' | null>
  }
  resetStorage(): Promise<unknown>
  readFile(path: string): Promise<Uint8Array | null>
  exportWorkspaceZip(dir?: string): Promise<{ blob: Blob; files: number }>
  importIntoWorkspace(files: readonly File[], dir?: string): Promise<{ imported: number; skipped: number }>
  deliverCallback(href: string): Promise<void>
  onEvent(listener: (event: SignInEvent | AssetEvent) => void): () => void
}
/** The slice of upstream's `ctx.workspaces` (`@deepseek-ai/dsh-api-workspace-controller`) used here. */
interface WorkspaceView { workspaceId: string; path: string; title: string }
interface Workspaces {
  list: { getSnapshot(): { items: readonly WorkspaceView[] }; subscribe(listener: () => void): () => void }
  create(input: { path: string }): Promise<WorkspaceView>
}

const api = (): BrowserApi | undefined => (globalThis as { __DSH_BROWSER__?: BrowserApi }).__DSH_BROWSER__

const WISP_LOCAL_URL = 'ws://127.0.0.1:5001/'
const WISP_LOCAL_COMMAND = 'npx -p @mercuryworkshop/wisp-js wisp-js-server'

const zh = /^zh\b/i.test(document.documentElement.lang || navigator.language)
const T = zh
  ? {
      reset: '浏览器数据', resetDesc: '工作区、会话、设置与密钥都保存在此浏览器中', resetBtn: '清空',
      usage: (size: string) => `已用 ${size}`, notPersisted: '空间不足时可能被浏览器清理',
      import: '上传工作区', importDesc: '把 ZIP 压缩包解压为新的工作区。也可在文件面板中轻点文件夹旁的「…」或右键点击文件夹，上传文件到该目录。', importBtn: '上传',
      imported: (name: string) => `已创建工作区 ${name}`,
      export: '导出工作区', exportDesc: '把一个工作区下载为 ZIP。也可在文件面板中轻点文件夹旁的「…」或右键点击文件夹，下载该目录。', exportBtn: '导出', noWorkspaces: '没有可导出的工作区',
      resetTitle: '清空浏览器数据？', resetBody: '此操作无法撤销。建议先导出工作区。', cancel: '取消', confirmReset: '清空并重新加载',
      finishTitle: '完成 DeepSeek 登录', finishBody: '点击下方“打开 DeepSeek 登录页”（或复制链接到 Safari 打开）并完成授权；跳转到一个无法打开的 127.0.0.1:… 页面后，复制地址栏链接粘贴到下面（有无 http:// 均可）。',
      openSignIn: '打开 DeepSeek 登录页', copySignIn: '复制登录链接', copied: '已复制', pasteCallback: '粘贴', preparingSignIn: '正在准备登录链接…',
      finish: '完成登录', close: '关闭', working: '处理中…',
      menuUpload: '上传文件到此处', menuDownload: '下载为 ZIP', menuUploaded: (n: number) => `已上传 ${String(n)} 个文件`, menuOutside: '只能对工作区或浏览器存储中的文件夹操作',
      network: '网络', hosts: '主机', data: '数据',
      dataGroup: '数据管理', storageGroup: '工作区与存储',
      egressGroup: '公网出口',
      egressTitle: '出口',
      egressDesc: '浏览器优先直连。内置代理列表、需要代理的只读请求和沙箱公网连接使用所选出口。出口不可用时不会切换到其他代理。',
      egressWisp: 'Wisp 代理',
      egressTailscale: 'Tailscale',
      egressEasytier: 'EasyTier',
      routeWisp: (server: string) => `当前经 Wisp 代理（${server}）。`,
      routeTsOffline: 'Tailscale 未连接，需要代理的请求将失败。请在下方「组网」中连接 Tailscale。',
      routeTsNoExit: '尚未选择 Exit Node，需要代理的请求将失败。',
      routeTsExit: (name: string) => `当前经 Tailscale Exit Node ${name}。`,
      routeEtOffline: 'EasyTier 未连接，需要代理的请求将失败。请在下方「组网」中连接 EasyTier。',
      routeEtNoExit: 'EasyTier 未设置出口节点，需要代理的请求将失败。在下方 EasyTier 中填写出口节点后重新连接。',
      routeEtExit: (ip: string) => `沙箱经 EasyTier 出口节点 ${ip}。浏览器暂不支持通过 EasyTier 代理 HTTP。`,
      wispServerDefault: '默认节点',
      wispServerLocal: '本机',
      wispTitle: 'Wisp 代理服务器',
      wispDesc: '选择 Wisp 作为公网出口时使用。其他出口断开时不会自动切换到 Wisp。',
      wispDefault: '默认', wispLocal: '本地', wispCustom: '自定义',
      wispLocalHint: `在本机运行 ${WISP_LOCAL_COMMAND}，然后经 ${WISP_LOCAL_URL} 连接。`,
      wispSave: '保存',
      wispSaved: '已保存 Wisp 代理地址',
      wispLocalDone: '已切换到本地 Wisp 代理',
      wispResetDone: '已恢复默认 Wisp 代理节点',
      meshGroup: '组网',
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
      etTitle: 'EasyTier',
      etDesc: '用相同的网络名称和密钥，让设备与 Linux 沙箱互通。',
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
      etNotice: '同一网络的设备可以访问沙箱中对外监听的服务。请使用独立的网络密钥。',
      etRelay: '其他设备也请添加此中继',
      etCopyRelay: '复制中继地址',
      etIpv4Label: '虚拟 IPv4 / CIDR',
      etExitLabel: '出口节点 IPv4',
      etConnectedSummary: (ip: string) => `中继已连接 · 虚拟 IPv4 ${ip}`,
      sandboxGroup: 'Linux 沙箱',
      sandboxTitle: '运行状态',
      sandboxProgress: '正在准备本地 Linux',
      sandboxDescIdle: '本地任务按需下载并启动 Linux。聊天和 SSH 无需下载。',
      sandboxDescRunning: (ms: number) => `运行中，启动耗时 ${String(Math.round(ms / 100) / 10)} 秒。`,
      sandboxUnsupported: (problems: string) => `当前浏览器无法运行沙箱：${problems}`,
      remoteGroup: '远程主机',
      savedHostsTitle: '已保存的远程主机',
      savedHostsDesc: '使用标准 SSH，命令以远程账号的权限执行。',
      addHost: '添加主机',
      editHost: '编辑',
      deleteHost: '删除',
      noHosts: '尚未保存任何远程主机。',
      tailnetPeersTitle: 'Tailnet 在线节点',
      tailnetPeersDesc: '从当前 Tailscale 网络快速添加 SSH 节点。',
      quickAdd: '添加',
      hostModalAdd: '添加远程主机',
      hostModalEdit: '编辑远程主机',
      saveHost: '保存主机',
      persistSecret: '在此浏览器中记住凭据',
    }
  : {
      reset: 'Browser data', resetDesc: 'Workspaces, sessions, settings and keys are stored in this browser', resetBtn: 'Clear',
      usage: (size: string) => `${size} used`, notPersisted: 'may be evicted when storage runs low',
      import: 'Upload workspace', importDesc: 'Unpack a ZIP archive into a new workspace. In Files, you can also tap … next to a folder or right-click it to upload files.', importBtn: 'Upload',
      imported: (name: string) => `Created workspace ${name}`,
      export: 'Export workspace', exportDesc: 'Download a workspace as a ZIP archive. In Files, you can also tap … next to a folder or right-click it.', exportBtn: 'Export', noWorkspaces: 'No workspaces to export',
      resetTitle: 'Clear browser data?', resetBody: 'This cannot be undone. Consider exporting the workspace first.', cancel: 'Cancel', confirmReset: 'Clear and reload',
      finishTitle: 'Finish DeepSeek sign-in', finishBody: 'Tap “Open DeepSeek sign-in” (or copy the link into Safari) and approve; when it lands on an unreachable 127.0.0.1:… page, copy the address bar URL and paste it below (with or without http://).',
      openSignIn: 'Open DeepSeek sign-in', copySignIn: 'Copy sign-in link', copied: 'Copied', pasteCallback: 'Paste', preparingSignIn: 'Preparing sign-in link…',
      finish: 'Finish sign-in', close: 'Close', working: 'Working…',
      menuUpload: 'Upload files here', menuDownload: 'Download as ZIP', menuUploaded: (n: number) => `Uploaded ${String(n)} file(s)`, menuOutside: 'Only folders in workspaces or browser storage are supported',
      network: 'Network', hosts: 'Hosts', data: 'Data',
      dataGroup: 'Data management', storageGroup: 'Workspaces and storage',
      egressGroup: 'Internet egress',
      egressTitle: 'Exit through',
      egressDesc: 'The browser tries direct access first. Preset origins, blocked reads and sandbox traffic use the selected exit. If unavailable, requests fail.',
      egressWisp: 'Wisp proxy',
      egressTailscale: 'Tailscale',
      egressEasytier: 'EasyTier',
      routeWisp: (server: string) => `Now using the Wisp proxy (${server}).`,
      routeTsOffline: 'Tailscale is not connected, so requests requiring a proxy will fail. Connect it under Private networks below.',
      routeTsNoExit: 'No Exit Node selected, so requests requiring a proxy will fail.',
      routeTsExit: (name: string) => `Now using the Tailscale Exit Node ${name}.`,
      routeEtOffline: 'EasyTier is not connected, so requests requiring a proxy will fail. Connect it under Private networks below.',
      routeEtNoExit: 'EasyTier has no exit node set, so requests requiring a proxy will fail. Add one under EasyTier below and reconnect.',
      routeEtExit: (ip: string) => `Sandbox traffic uses the EasyTier exit node ${ip}. Browser HTTP over EasyTier is unavailable.`,
      wispServerDefault: 'built-in server',
      wispServerLocal: 'this machine',
      wispTitle: 'Wisp proxy server',
      wispDesc: 'Used when Wisp is selected. Other exits never fall back to Wisp.',
      wispDefault: 'Default', wispLocal: 'Local', wispCustom: 'Custom',
      wispLocalHint: `Run ${WISP_LOCAL_COMMAND} on this machine; it is reached at ${WISP_LOCAL_URL}.`,
      wispSave: 'Save',
      wispSaved: 'Saved Wisp proxy URL',
      wispLocalDone: 'Switched to the local Wisp proxy',
      wispResetDone: 'Restored built-in Wisp proxy',
      meshGroup: 'Private networks',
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
      etTitle: 'EasyTier',
      etDesc: 'Use the same network name and secret on each device to reach the Linux sandbox.',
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
      etRelay: 'Add this relay on your other devices',
      etCopyRelay: 'Copy relay address',
      etIpv4Label: 'Virtual IPv4 / CIDR',
      etExitLabel: 'Exit node IPv4',
      etConnectedSummary: (ip: string) => `Relay connected · Virtual IPv4 ${ip}`,
      sandboxGroup: 'Linux sandbox',
      sandboxTitle: 'Status',
      sandboxProgress: 'Preparing local Linux',
      sandboxDescIdle: 'Local tasks start Linux on demand. Chat and SSH do not need it.',
      sandboxDescRunning: (ms: number) => `Running, started in ${String(Math.round(ms / 100) / 10)} s.`,
      sandboxUnsupported: (problems: string) => `This browser cannot run the sandbox: ${problems}`,
      remoteGroup: 'Remote hosts',
      savedHostsTitle: 'Saved remote hosts',
      savedHostsDesc: 'Standard SSH. Commands run with the remote account’s permissions.',
      addHost: 'Add host',
      editHost: 'Edit',
      deleteHost: 'Delete',
      noHosts: 'No remote hosts saved yet.',
      tailnetPeersTitle: 'Tailnet peers',
      tailnetPeersDesc: 'Quick-add a peer from your connected Tailscale network.',
      quickAdd: 'Add',
      hostModalAdd: 'Add remote host',
      hostModalEdit: 'Edit remote host',
      saveHost: 'Save host',
      persistSecret: 'Remember credentials in this browser',
    }

// ── layout, matching upstream Settings rows (PreferenceRow) ──────────────────
const row: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, padding: '16px 0', borderBottom: '0.5px solid var(--dsw-alias-border-l2)', flexWrap: 'wrap' }
const rowText: CSSProperties = { flex: '1 1 240px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4, paddingRight: 16 }
const title: CSSProperties = { fontSize: 14, lineHeight: '22px', color: 'var(--dsw-alias-label-primary)' }
const desc: CSSProperties = { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' }
const note = (error: boolean): CSSProperties => ({ fontSize: 12, lineHeight: '18px', color: error ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)' })

function Row({ heading, description, children, message, last }: { heading: string; description: ReactNode; children?: ReactNode; message?: { text: string; error: boolean } | null; last?: boolean }) {
  return (
    <div style={last ? { ...row, borderBottom: 'none' } : row}>
      <div style={rowText}>
        <div style={title}>{heading}</div>
        <div style={desc}>{description}</div>
        {message ? <div role="status" style={note(message.error)}>{message.text}</div> : null}
      </div>
      {children}
    </div>
  )
}

const formatBytes = (n: number): string => n < 1024 ? `${String(n)} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

function useAction() {
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const run = (task: () => Promise<string | void>): void => {
    setBusy(true)
    setMessage(null)
    task().then((text) => { if (text) setMessage({ text, error: false }) }, (error: unknown) => { setMessage({ text: errorText(error), error: true }) })
      .finally(() => { setBusy(false) })
  }
  return { message, busy, run }
}

// ── Settings → Data ─────────────────────────────────────────────────────
const STORAGE_CHANGED = 'dsh-browser:storage-changed'

/** Set in `apply`; rows only render after the plugin is applied. */
let workspaces: Workspaces
const subscribeWorkspaces = (listener: () => void): () => void => workspaces.list.subscribe(listener)
const workspaceSnapshot = () => workspaces.list.getSnapshot()

function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.click()
  setTimeout(() => { URL.revokeObjectURL(url) }, 10_000)
}

/** Ask for files with a transient input (menus have no persistent DOM to host one). */
function pickFiles(options: { accept?: string; multiple?: boolean } = { multiple: true }): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = options.multiple ?? false
    if (options.accept) input.accept = options.accept
    input.addEventListener('change', () => { resolve(Array.from(input.files ?? [])) }, { once: true })
    input.addEventListener('cancel', () => { resolve([]) }, { once: true })
    input.click()
  })
}

/** Unpack a ZIP into a fresh `/workspaces/<name>` and register it as an upstream Workspace. */
async function uploadWorkspace(zip: File): Promise<WorkspaceView> {
  const base = zip.name.replace(/\.zip$/i, '').replace(/[/\\\0]/g, '_').trim() || 'workspace'
  const taken = async (name: string): Promise<boolean> =>
    workspaceSnapshot().items.some(w => w.title === name)
    // `readFile` resolves null only for a missing path; a directory rejects.
    || await api()!.readFile(`/workspaces/${name}`).then(bytes => bytes !== null, () => true)
  let name = base
  for (let n = 2; await taken(name); n++) name = `${base}-${String(n)}`
  await api()!.importIntoWorkspace([zip], `/workspaces/${name}`)
  return await workspaces.create({ path: `/workspaces/${name}` })
}

function ImportRow() {
  const { message, busy, run } = useAction()
  return (
    <Row heading={T.import} description={T.importDesc} message={message}>
      <Button variant="outline" disabled={busy} onClick={() => {
        void pickFiles({ accept: '.zip,application/zip' }).then(([zip]) => {
          if (zip === undefined) return
          run(async () => {
            const workspace = await uploadWorkspace(zip).catch(error => {
              void feedback('error')
              throw error
            })
            window.dispatchEvent(new Event(STORAGE_CHANGED))
            void feedback('success')
            return T.imported(workspace.title)
          })
        })
      }}>{busy ? T.working : T.importBtn}</Button>
    </Row>
  )
}

function ExportRow() {
  const [open, setOpen] = useState(false)
  const { message, busy, run } = useAction()
  const items = useSyncExternalStore(subscribeWorkspaces, workspaceSnapshot).items.filter(w => inBrowserStorage(w.path))
  return (
    <Row heading={T.export} description={T.exportDesc} message={message}>
      <Menu open={open} onClose={() => { setOpen(false) }} portal align="end"
        items={items.length > 0
          ? items.map(w => ({ id: w.workspaceId, label: w.title }))
          : [{ id: '', label: T.noWorkspaces, disabled: true }]}
        onSelect={(id) => {
          setOpen(false)
          const workspace = items.find(w => w.workspaceId === id)
          if (workspace === undefined) return
          run(async () => { downloadBlob((await api()!.exportWorkspaceZip(workspace.path)).blob, `${workspace.title}.zip`) })
        }}
        anchor={<Button variant="outline" disabled={busy} aria-haspopup="menu" aria-expanded={open} onClick={() => { setOpen(!open) }}>
          {busy ? T.working : T.exportBtn}
        </Button>} />
    </Row>
  )
}

function BrowserDataRow({ last }: { last?: boolean }) {
  const [status, setStatus] = useState<StorageStatus | null>(null)
  const [open, setOpen] = useState(false)
  const { message, busy, run } = useAction()
  useEffect(() => {
    const refresh = (): void => { void api()?.storageStatus().then(setStatus, () => {}) }
    refresh()
    window.addEventListener(STORAGE_CHANGED, refresh)
    return () => { window.removeEventListener(STORAGE_CHANGED, refresh) }
  }, [])
  const detail = [
    T.resetDesc,
    status?.usage ? T.usage(formatBytes(status.usage.bytes)) : '',
    status?.persisted === false ? T.notPersisted : '',
  ].filter(Boolean).join(' · ')
  return (
    <Row heading={T.reset} description={detail} message={message} last={last}>
      <Button variant="outline" onClick={() => { setOpen(true) }} style={{ color: 'var(--dsw-alias-state-error-primary)' }}>{T.resetBtn}</Button>
      <Modal open={open} onClose={() => { setOpen(false) }} title={T.resetTitle} closeLabel={T.close} tone="warning" description={T.resetBody}
        footer={<>
          <Button variant="outline" onClick={() => { setOpen(false) }}>{T.cancel}</Button>
          <Button variant="primary" disabled={busy} onClick={() => { run(async () => { await api()!.resetStorage(); location.reload() }) }}>{T.confirmReset}</Button>
        </>} />
    </Row>
  )
}

function DataRows() {
  return <><ImportRow /><ExportRow /><BrowserDataRow last /></>
}

// ── Mesh node status, shared by the egress, private-network, and remote-host groups ──
function useTailscaleStatus(): [TailscaleStatus | null, (next: TailscaleStatus) => void] {
  const [status, setStatus] = useState<TailscaleStatus | null>(null)
  useEffect(() => {
    const ts = api()?.tailscale
    if (!ts) return
    void ts.getStatus().then(setStatus, () => {})
    return ts.onEvent((evt) => { if (evt.event === 'status' && evt.status) setStatus(evt.status) })
  }, [])
  return [status, setStatus]
}

function useEasyTierStatus(): [EasyTierStatus | null, (next: EasyTierStatus) => void] {
  const [status, setStatus] = useState<EasyTierStatus | null>(null)
  useEffect(() => {
    const et = api()?.easytier
    if (!et) return
    void et.getStatus().then(setStatus, () => {})
    return et.onEvent((evt) => { if (evt.event === 'status' && evt.status) setStatus(evt.status) })
  }, [])
  return [status, setStatus]
}

const tsRunning = (ts: TailscaleStatus | null): boolean => ts?.ipnState === 'Running'
/** Exit Nodes worth offering: online ones, plus the selected one so it never silently disappears. */
const tsExitNodes = (ts: TailscaleStatus | null): TailscalePeer[] => {
  const selected = ts?.config.exitNodeId ?? ''
  return (ts?.netMap?.peers ?? []).filter(p => p.exitNodeOption && (p.online !== false || p.id === selected))
}
const peerLabel = (peer: TailscalePeer): string => `${peer.name || peer.hostName} (${peer.addresses[0] ?? peer.id})`

// ── Network → Internet egress ──────────────────────────────────────────
type WispMode = 'default' | 'local' | 'custom'
const wispMode = (url: string | null): WispMode => url === null ? 'default' : url === WISP_LOCAL_URL ? 'local' : 'custom'

function egressRoute(prefs: HostPreferencesStatus, ts: TailscaleStatus | null, et: EasyTierStatus | null): { text: string; unavailable: boolean } {
  if (prefs.networkError) return { text: (zh ? '网络配置读取失败，请重新选择出口。' : 'Could not read network settings. Select an exit again. ') + prefs.networkError, unavailable: true }
  if (prefs.networkBackend === 'tailscale') {
    if (!tsRunning(ts)) return { text: T.routeTsOffline, unavailable: true }
    const exit = ts?.netMap?.peers.find(p => p.id === ts.config.exitNodeId)
    if (!ts?.config.exitNodeId) return { text: T.routeTsNoExit, unavailable: true }
    return { text: T.routeTsExit(exit ? peerLabel(exit) : ts.config.exitNodeId), unavailable: false }
  }
  if (prefs.networkBackend === 'easytier') {
    if (et?.running !== true) return { text: T.routeEtOffline, unavailable: true }
    const exits = et.config.exitNodes ?? []
    if (exits.length === 0) return { text: T.routeEtNoExit, unavailable: true }
    return { text: T.routeEtExit(exits.join(', ')), unavailable: false }
  }
  const mode = wispMode(prefs.wispUrl)
  const server = mode === 'default' ? T.wispServerDefault : mode === 'local' ? T.wispServerLocal : prefs.effectiveWispUrl
  return { text: T.routeWisp(server), unavailable: false }
}

function EgressRow({ prefs, onSaved, ts, et }: { prefs: HostPreferencesStatus | null; onSaved: (next: HostPreferencesStatus) => void; ts: TailscaleStatus | null; et: EasyTierStatus | null }) {
  const { message, busy, run } = useAction()
  const route = prefs ? egressRoute(prefs, ts, et) : null
  return (
    <Row heading={T.egressTitle} message={message} description={<>
      {T.egressDesc}
      {route ? <div role="note" style={{ ...note(false), marginTop: 4, color: route.unavailable ? 'var(--dsw-alias-state-warning-primary, var(--dsw-alias-label-secondary))' : 'var(--dsw-alias-label-secondary)' }}>{route.text}</div> : null}
    </>}>
      <SegmentedControl id="dsh-browser-egress" label={T.egressTitle} value={prefs?.networkBackend ?? 'wisp'}
        disabled={busy || prefs === null}
        options={[
          { value: 'wisp', label: T.egressWisp },
          { value: 'tailscale', label: T.egressTailscale },
          { value: 'easytier', label: T.egressEasytier },
        ]}
        onChange={(next) => {
          run(async () => { onSaved(await api()!.setPreferences({ networkBackend: next })) })
        }} />
    </Row>
  )
}

function TailscaleExitNodeRow({ ts, setTs }: { ts: TailscaleStatus | null; setTs: (next: TailscaleStatus) => void }) {
  const { message, busy, run } = useAction()
  const client = api()?.tailscale
  const exitNodes = tsExitNodes(ts)
  const description = !tsRunning(ts) ? T.tsExitOffline : exitNodes.length === 0 ? T.tsExitNoneAvailable : T.tsExitDesc
  return (
    <Row heading={T.tsExitTitle} description={description} message={message}>
      {tsRunning(ts) && exitNodes.length > 0 ? (
        <select aria-label={T.tsExitTitle} value={ts?.config.exitNodeId ?? ''} disabled={busy || !client} style={selectStyle}
          onChange={(e) => {
            const id = e.currentTarget.value
            run(async () => { setTs(await client!.setPrefs({ exitNodeId: id, routeAll: id !== '' })) })
          }}>
          <option value="">{T.tsExitNone}</option>
          {exitNodes.map(peer => <option key={peer.id} value={peer.id}>{peerLabel(peer)}</option>)}
        </select>
      ) : null}
    </Row>
  )
}

function WispProxyRow({ prefs, onSaved, last }: { prefs: HostPreferencesStatus | null; onSaved: (next: HostPreferencesStatus) => void; last?: boolean }) {
  const saved = prefs?.wispUrl ?? null
  const [mode, setMode] = useState<WispMode>(() => wispMode(saved))
  const [draft, setDraft] = useState(() => wispMode(saved) === 'custom' ? saved ?? '' : '')
  const { message, busy, run } = useAction()

  useEffect(() => {
    const next = wispMode(saved)
    setMode(next)
    setDraft(next === 'custom' ? saved ?? '' : '')
  }, [saved])

  const save = (url: string | null, okText: string): void => {
    run(async () => { onSaved(await api()!.setPreferences({ wispUrl: url })); return okText })
  }
  const trimmed = draft.trim()
  const dirty = trimmed !== '' && trimmed !== saved
  const saveDraft = (): void => { if (dirty && !busy) save(trimmed, T.wispSaved) }

  if (prefs?.networkBackend !== 'wisp') {
    return <Row heading={T.wispTitle} description={T.wispDesc} last={last} />
  }
  return (
    <Row heading={T.wispTitle} description={T.wispDesc} message={message} last={last}>
      <SegmentedControl id="dsh-browser-wisp" label={T.wispTitle} value={mode} disabled={busy || prefs === null}
        options={[{ value: 'default', label: T.wispDefault }, { value: 'local', label: T.wispLocal }, { value: 'custom', label: T.wispCustom }]}
        onChange={(next) => {
          setMode(next)
          if (next === 'default' && saved !== null) save(null, T.wispResetDone)
          else if (next === 'local' && saved !== WISP_LOCAL_URL) save(WISP_LOCAL_URL, T.wispLocalDone)
          else if (next === 'custom') setDraft(saved ?? '')
        }} />
      {mode === 'default' ? null : (
        <div id={`dsh-browser-wisp-${mode}-panel`} role="tabpanel" aria-labelledby={`dsh-browser-wisp-${mode}`} style={{ flex: '1 1 100%' }}>
          {mode === 'local'
            ? <div style={desc}>{T.wispLocalHint}</div>
            : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, maxWidth: 460 }}>
                <Input type="url" inputMode="url" aria-label={T.wispTitle} autoCapitalize="off" autoCorrect="off" spellCheck={false}
                  value={draft} placeholder="wss://wisp.example.com/"
                  onChange={(e) => { setDraft(e.currentTarget.value) }}
                  onKeyDown={(e) => { if (e.key === 'Enter') saveDraft() }}
                  style={{ flex: 1, minWidth: 180 }} />
                <Button variant="outline" disabled={busy || !dirty} onClick={saveDraft}>{busy ? T.working : T.wispSave}</Button>
              </div>
            )}
        </div>
      )}
    </Row>
  )
}

// ── Network → Private networks ─────────────────────────────────────────
function TailscaleRow({ ts: status, setTs: setStatus, last }: { ts: TailscaleStatus | null; setTs: (next: TailscaleStatus) => void; last?: boolean }) {
  const [authKey, setAuthKey] = useState('')
  const [controlURL, setControlURL] = useState('')
  const { message, busy, run } = useAction()
  const savedControlURL = status?.config.controlURL
  useEffect(() => { if (savedControlURL) setControlURL(savedControlURL) }, [savedControlURL])

  const ts = api()?.tailscale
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
        <Button variant="outline" disabled={busy || !ts} onClick={() => {
          run(async () => { await ts!.logout() })
        }}>{busy ? T.working : T.tsLogout}</Button>
      ) : status?.ipnState === 'NeedsLogin' ? (
        <Button variant="primary" disabled={busy || !ts} onClick={() => {
          run(async () => { await ts!.login() })
        }}>{busy ? T.working : T.tsSignIn}</Button>
      ) : (
        <Button variant="primary" disabled={busy || !ts || isLocked} onClick={() => {
          run(async () => {
            const next = await ts!.start({
              ...(authKey.trim() ? { authKey: authKey.trim() } : {}),
              ...(controlURL.trim() ? { controlURL: controlURL.trim() } : {}),
            })
            setStatus(next)
            if (!authKey.trim() && next.ipnState === 'NeedsLogin') await ts!.login()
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

function easyTierSummary(status: EasyTierStatus | null): string {
  switch (status?.phase) {
    case 'unsupported': return T.etUnsupported
    case 'locked-by-other-tab': return T.etLocked
    case 'loading-wasm': return T.etLoadingWasm
    case 'starting': return T.etStarting
    case 'running':
      if (!status.peerCount) return status.error ? T.etRetry : T.etWaiting
      return status.ipv4 ? T.etConnectedSummary(status.ipv4) : T.etDhcp
    default: return status?.error || T.etDesc
  }
}

function EasyTierRow({ et: status, setEt: setStatus, last }: { et: EasyTierStatus | null; setEt: (next: EasyTierStatus) => void; last?: boolean }) {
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

  const et = api()?.easytier
  const isRunning = status?.running === true
  const isUnsupported = status?.phase === 'unsupported'
  const isLocked = status?.phase === 'locked-by-other-tab'
  const customPeers = peers.split(/[\s,]+/).filter(Boolean)
  const relay = customPeers.join(', ') || DEFAULT_EASYTIER_RELAY
  const { copied, onCopy } = useClipboardCopy(relay)
  const copyRelay = <Button variant="outline" onClick={onCopy}>{copied ? T.copied : T.etCopyRelay}</Button>
  const needsSecret = !customPeers.length || customPeers.includes(DEFAULT_EASYTIER_RELAY)
  const canConnect = !busy && Boolean(et) && !isUnsupported && !isLocked && networkName.trim() !== ''
    && (!needsSecret || networkSecret.trim() !== '')

  return (
    <Row heading={T.etTitle} description={easyTierSummary(status)} message={editing ? null : message} last={last}>
      {isRunning && copyRelay}
      {isRunning ? (
        <Button variant="outline" disabled={busy || !et} onClick={() => {
          run(async () => { setStatus(await et!.stop()) })
        }}>{busy ? T.working : T.etDisconnect}</Button>
      ) : (
        <Button variant="primary" disabled={busy || !et || isUnsupported || isLocked}
          onClick={() => setEditing(true)}>{T.etConnect}</Button>
      )}
      <Modal open={editing && !isRunning} title={T.etConnect} closeLabel={T.close} onClose={() => setEditing(false)}
        className="network-editor" contentClassName="network-editor-content"
        footer={<>
          <Button variant="outline" onClick={() => setEditing(false)}>{busy ? T.close : T.cancel}</Button>
          <Button variant="primary" disabled={!canConnect} onClick={() => run(async () => {
            const next = await et!.start({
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
              <div style={desc}>{zh ? '仅在使用 EasyTier 作为公网出口时需要。' : 'Required only when EasyTier is the internet exit.'}</div>
            </div>
          </details>
          {(message || status?.error) && <div role="alert" style={note(true)}>{message?.text ?? status?.error}</div>}
        </div>
      </Modal>
    </Row>
  )
}

// ── Hosts → Linux sandbox ────────────────────────────────────────────
function SandboxRow() {
  const [vm, setVm] = useState<VmStatus | null>(null)
  useEffect(() => { void api()?.vmStatus().then(setVm, () => {}) }, [])
  const description = vm && !vm.support.ok
    ? T.sandboxUnsupported(vm.support.problems.join(' · '))
    : vm?.running
      ? T.sandboxDescRunning(vm.bootMs ?? 0)
      : T.sandboxDescIdle
  return <Row heading={T.sandboxTitle} description={description} last />
}

// ── Hosts → Remote hosts ─────
const selectStyle: CSSProperties = {
  padding: '6px 10px',
  borderRadius: 6,
  border: '1px solid var(--dsw-alias-border-l2)',
  background: 'transparent',
  color: 'inherit',
  fontSize: 13,
}

interface HostFormDraft {
  id: string
  label: string
  transport: RemoteTransportKind
  host: string
  port: string
  username: string
  authMethod: RemoteAuthMethod
  workingDirectory: string
  password: string
  privateKeyPem: string
  passphrase: string
  persistSecret: boolean
}

function emptyDraft(prefill?: Partial<HostFormDraft>): HostFormDraft {
  const transport: RemoteTransportKind = prefill?.transport ?? 'auto'
  const defaultAuth: RemoteAuthMethod = transport === 'tailscale' ? 'tailscale' : 'privateKey'
  return {
    id: prefill?.id ?? `host-${Date.now().toString(36)}`,
    label: prefill?.label ?? '',
    transport,
    host: prefill?.host ?? '',
    port: prefill?.port ?? '22',
    username: prefill?.username ?? '',
    authMethod: prefill?.authMethod ?? defaultAuth,
    workingDirectory: prefill?.workingDirectory ?? '',
    password: '',
    privateKeyPem: '',
    passphrase: '',
    persistSecret: false,
  }
}

const plainInput = { autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false }
const field: CSSProperties = { ...note(false), display: 'grid', gridTemplateColumns: 'minmax(0,1fr)', gap: 4 }
const hostLine = (h: RemoteHostConfig) => h.username + '@' + h.host + ':' + h.port
const networkNames = { auto: zh ? '自动 · 私网优先' : 'Auto · private networks first', tailscale: 'Tailscale', easytier: 'EasyTier' }
const authNames = { tailscale: 'Tailscale SSH', privateKey: zh ? '私钥' : 'Private key', password: zh ? '密码' : 'Password' }

function HostEditor({ initial, existing, close, saved }: {
  initial: HostFormDraft; existing?: RemoteHostConfig; close(): void; saved(): void
}) {
  const ssh = api()!.remoteHosts!
  const [draft, setDraft] = useState(initial)
  const [scope, setScope] = useState<'browser' | 'tab' | null>(null)
  const { message, busy, run } = useAction()
  useEffect(() => {
    if (!existing) return
    run(async () => {
      const value = await ssh.credentialScope(existing.id)
      setScope(value)
      setDraft(d => ({ ...d, persistSecret: value === 'browser' }))
    })
  }, [])
  const host = draft.host.trim()
  const username = draft.username.trim()
  const port = Number(draft.port)
  const dir = draft.workingDirectory.trim()
  const { transport, authMethod } = draft
  const retain = scope && existing && existing.host === host && existing.port === port && existing.transport === transport
    && existing.username === username && existing.authMethod === authMethod
  const credentialHint = retain ? (zh ? '留空以保留原凭据' : 'Leave blank to keep current credentials') : ''
  const secret = authMethod === 'password' && draft.password ? { password: draft.password }
    : authMethod === 'privateKey' && draft.privateKeyPem.trim() ? { privateKeyPem: draft.privateKeyPem, passphrase: draft.passphrase || undefined }
    : undefined
  const problem = /[\s/@?#]/.test(host) || (host.includes(':') && !host.includes('::') && host.split(':').length !== 8)
    ? (zh ? '只需填写主机名或 IP，端口请单独填写。' : 'Enter a hostname or IP address. Use the separate port field.')
    : !/^\d+$/.test(draft.port) || port < 1 || port > 65535
    ? (zh ? '端口应为 1 到 65535 的整数。' : 'Enter a port from 1 to 65535.')
    : dir && dir !== '~' && !dir.startsWith('/') && !dir.startsWith('~/')
    ? (zh ? '目录应以 / 或 ~/ 开头。' : 'Start the directory with / or ~/.')
    : ''
  const valid = host && username && !problem && (authMethod === 'tailscale' || secret || retain)
  const save = () => run(async () => {
    await ssh.save({
      ...existing, id: draft.id, label: draft.label.trim() || host, host, username, port, transport, authMethod,
      workingDirectory: dir || undefined,
    }, secret, authMethod === 'tailscale' ? undefined : draft.persistSecret)
    saved()
  })
  return <Modal open title={existing ? T.hostModalEdit : T.hostModalAdd} closeLabel={T.close} onClose={close}
    className="ssh-editor" contentClassName="ssh-editor-fields"
    footer={<>
      <Button variant="outline" onClick={close}>{T.cancel}</Button>
      <Button variant="primary" disabled={busy || !valid} onClick={save}>{busy ? T.working : T.saveHost}</Button>
    </>}>
    <style>{'.ssh-editor[role=dialog]{width:min(460px,100%);max-height:100%}.ssh-editor .ssh-editor-fields{overflow:auto;min-height:0}'}</style>
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr)', gap: 12 }}>
      <label style={field}>{zh ? '名称（可选）' : 'Name (optional)'}
        <Input data-modal-autofocus value={draft.label} placeholder={zh ? '例如，开发服务器' : 'Development server'}
          onChange={e => setDraft({ ...draft, label: e.currentTarget.value })} />
      </label>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) 80px', gap: 10 }}>
        <label style={field}>{zh ? '主机地址' : 'Host'}
          <Input {...plainInput} value={draft.host} placeholder="dev.example.com" onChange={e => setDraft({ ...draft, host: e.currentTarget.value })} />
        </label>
        <label style={field}>{zh ? '端口' : 'Port'}
          <Input value={draft.port} inputMode="numeric" onChange={e => setDraft({ ...draft, port: e.currentTarget.value })} />
        </label>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', gap: 10 }}>
        <label style={field}>{zh ? '用户名' : 'Username'}
          <Input {...plainInput} value={draft.username} placeholder="alice" onChange={e => setDraft({ ...draft, username: e.currentTarget.value })} />
        </label>
        <label style={field}>{zh ? '远程目录' : 'Remote directory'}
          <Input {...plainInput} value={draft.workingDirectory} placeholder="~" onChange={e => setDraft({ ...draft, workingDirectory: e.currentTarget.value })} />
        </label>
      </div>
      {problem && <div role="alert" style={note(true)}>{problem}</div>}
      <label style={field}>{zh ? '连接网络' : 'Network'}
        <select value={transport} style={selectStyle} onChange={e => {
          const network = e.currentTarget.value as RemoteTransportKind
          setDraft({ ...draft, transport: network, authMethod: network !== 'tailscale' && authMethod === 'tailscale' ? 'privateKey' : authMethod })
        }}>
          {Object.entries(networkNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select>
      </label>
      <label style={field}>{zh ? '认证方式' : 'Authentication'}
        <select value={authMethod} style={selectStyle} onChange={e => setDraft({ ...draft, authMethod: e.currentTarget.value as RemoteAuthMethod })}>
          {transport === 'tailscale' && <option value="tailscale">Tailscale SSH</option>}
          <option value="privateKey">{authNames.privateKey}</option>
          <option value="password">{authNames.password}</option>
        </select>
      </label>
      {authMethod === 'password' && <label style={field}>{authNames.password}
        <Input type="password" value={draft.password} placeholder={credentialHint} onChange={e => setDraft({ ...draft, password: e.currentTarget.value })} />
      </label>}
      {authMethod === 'privateKey' && <>
        <label style={field}>{authNames.privateKey}
          <textarea {...plainInput} value={draft.privateKeyPem} placeholder={credentialHint || '-----BEGIN OPENSSH PRIVATE KEY-----'} rows={3}
            onChange={e => setDraft({ ...draft, privateKeyPem: e.currentTarget.value })} style={{ ...selectStyle, fontFamily: 'monospace', fontSize: 11, resize: 'vertical' }} />
        </label>
        <label style={field}>{zh ? '私钥口令（可选）' : 'Key passphrase (optional)'}
          <Input type="password" disabled={!draft.privateKeyPem.trim()} value={draft.passphrase} onChange={e => setDraft({ ...draft, passphrase: e.currentTarget.value })} />
        </label>
      </>}
      {authMethod !== 'tailscale' && <div>
        <label style={{ ...note(false), display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
          <input type="checkbox" checked={draft.persistSecret} onChange={e => setDraft({ ...draft, persistSecret: e.currentTarget.checked })} />
          {T.persistSecret}
        </label>
        <div style={desc}>{zh ? '不勾选时，凭据仅保留在当前标签页，刷新后仍可用。' : 'When unchecked, credentials survive reloads in this tab only.'}</div>
      </div>}
      {message && <div role="alert" style={note(true)}>{message.text}</div>}
    </div>
  </Modal>
}

function HostRow({ host, edit, reload }: { host: RemoteHostConfig; edit(): void; reload(): void }) {
  const ssh = api()!.remoteHosts!
  const [checking, setChecking] = useState<AbortController | null>(null)
  useEffect(() => () => checking?.abort(), [checking])
  const [confirm, setConfirm] = useState(false)
  const { message, busy, run } = useAction()
  const check = () => {
    const controller = new AbortController()
    setChecking(controller)
    run(async () => {
      try {
        const path = await ssh.check(host.id, controller.signal)
        return (zh ? '连接成功 · ' : 'Connected · ') + path
      } catch (err) {
        if (!controller.signal.aborted) throw err
      } finally {
        setChecking(null)
        reload()
      }
    })
  }
  return <div role="group" aria-label={host.label} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px', borderRadius: 10,
    border: '1px solid var(--dsw-alias-border-l2)', flexWrap: 'wrap', overflowWrap: 'anywhere', minWidth: 0 }}>
    <div style={{ minWidth: 0, flex: '1 1 210px' }}>
      <div style={title}>{host.label}</div>
      <div style={note(false)}>{hostLine(host)} · {host.workingDirectory || '~'}</div>
      <div style={desc}>{networkNames[host.transport]} · {authNames[host.authMethod]}</div>
      {host.hostKeyFingerprint && <details style={desc}>
        <summary style={{ cursor: 'pointer' }}>{zh ? 'SSH 指纹' : 'SSH fingerprint'}</summary>
        <code>{host.hostKeyFingerprint}</code>
      </details>}
    </div>
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      {checking ? <Button variant="outline" onClick={() => checking.abort()}>{T.cancel}</Button>
        : <Button variant="outline" disabled={busy} onClick={check}>{zh ? '测试 SSH' : 'Test SSH'}</Button>}
      <Button variant="outline" disabled={busy} onClick={edit}>{T.editHost}</Button>
      <Button variant="outline" disabled={busy} onClick={() => setConfirm(true)}>{T.deleteHost}</Button>
    </div>
    {(checking || message) && <div role="status" style={{ ...note(!!message?.error), flexBasis: '100%' }}>
      {checking ? (zh ? '正在连接…' : 'Connecting…') : message?.text}
    </div>}
    <Modal open={confirm} title={zh ? '删除远程主机？' : 'Delete remote host?'} tone="warning" closeLabel={T.close}
      onClose={() => setConfirm(false)} footer={<>
        <Button variant="outline" onClick={() => setConfirm(false)}>{T.cancel}</Button>
        <Button variant="primary" disabled={busy} onClick={() => run(async () => {
          await ssh.delete(host.id)
          reload()
        })}>{T.deleteHost}</Button>
      </>}>
      <p style={{ overflowWrap: 'anywhere' }}>{hostLine(host)}</p>
      {zh ? '此浏览器将删除主机和凭据，已绑定的任务将无法再连接。远程文件不受影响。'
        : 'This removes the host and credentials from this browser. Linked tasks will lose access. Remote files are unaffected.'}
    </Modal>
  </div>
}

function RemoteHostsGroup({ ts: tsStatus }: { ts: TailscaleStatus | null }) {
  const [hosts, setHosts] = useState<RemoteHostConfig[]>([])
  const [draft, setDraft] = useState<HostFormDraft | null>(null)
  const reloadHosts = () => { void api()!.remoteHosts!.list().then(setHosts) }
  useEffect(reloadHosts, [])

  const peers = (tsStatus?.netMap?.peers ?? []).filter(p => p.online === true)
  return (
    <>
      <Row heading={T.savedHostsTitle} description={T.savedHostsDesc} last={peers.length === 0}>
        <Button variant="outline" onClick={() => setDraft(emptyDraft())}>
          {T.addHost}
        </Button>
        <div style={{ flex: '1 1 100%', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {!hosts.length && <div style={desc}>{T.noHosts}</div>}
          {hosts.map(h => <HostRow key={h.id} host={h} reload={reloadHosts}
            edit={() => setDraft(emptyDraft({ ...h, port: String(h.port) }))} />)}
        </div>
      </Row>

      {peers.length > 0 ? (
        <Row heading={T.tailnetPeersTitle} description={T.tailnetPeersDesc} last>
          <div style={{ flex: '1 1 100%', display: 'flex', flexDirection: 'column', gap: 6 }}>
            {peers.map(p => (
              <div key={p.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 10px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)' }}>
                <div style={{ minWidth: 0 }}>
                  <div style={title}>{p.hostName || p.name} {p.tailscaleSSHEnabled ? '· Tailscale SSH' : ''}</div>
                  <div style={desc}>{p.name} · {p.addresses[0] ?? ''}</div>
                </div>
                <Button variant="outline" onClick={() => {
                  setDraft(emptyDraft({
                    label: p.hostName || p.name,
                    transport: 'tailscale',
                    host: p.name.replace(/\.$/, '') || p.addresses[0] || '',
                    authMethod: p.tailscaleSSHEnabled ? 'tailscale' : 'privateKey',
                  }))
                }}>{T.quickAdd}</Button>
              </div>
            ))}
          </div>
        </Row>
      ) : null}

      {draft && <HostEditor initial={draft} existing={hosts.find(h => h.id === draft.id)}
        close={() => setDraft(null)} saved={() => { setDraft(null); reloadHosts() }} />}
    </>
  )
}

// ── Overlay: open sign-in link (for iOS/blocked popups) and paste loopback callback ──
interface PendingSignIn {
  readonly callbackOrigin: string
  readonly authorizeUrl?: string
}

const pending = (() => {
  let current: PendingSignIn | null = null
  let latestAuthorizeUrl: string | undefined
  const listeners = new Set<() => void>()
  const emit = (): void => { for (const l of listeners) l() }
  return {
    get: () => current,
    set: (value: PendingSignIn | null) => {
      if (value === null) {
        current = null
        latestAuthorizeUrl = undefined
      } else {
        current = value.authorizeUrl === undefined && latestAuthorizeUrl !== undefined
          ? { ...value, authorizeUrl: latestAuthorizeUrl }
          : value
      }
      emit()
    },
    setAuthorizeUrl: (authorizeUrl: string | undefined) => {
      latestAuthorizeUrl = authorizeUrl
      if (current === null || current.authorizeUrl === authorizeUrl) return
      current = authorizeUrl === undefined ? { callbackOrigin: current.callbackOrigin } : { ...current, authorizeUrl }
      emit()
    },
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
})()

const signInLinkStyle: CSSProperties = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
  padding: '6px 12px', borderRadius: 8, fontSize: 13, fontWeight: 500,
  textDecoration: 'none', color: '#fff',
  background: 'var(--dsw-alias-brand-primary, #4d6bfe)',
}

function FinishSignInModal() {
  const event = useSyncExternalStore(pending.subscribe, pending.get)
  const [value, setValue] = useState('')
  const [copied, setCopied] = useState(false)
  const { message, busy, run } = useAction()
  const close = (): void => { setValue(''); setCopied(false); pending.set(null) }
  return (
    <Modal open={event !== null} onClose={close} title={T.finishTitle} closeLabel={T.close} description={T.finishBody}
      footer={<>
        <Button variant="outline" onClick={close}>{T.cancel}</Button>
        <Button variant="primary" disabled={busy || value.trim() === ''} onClick={() => { run(async () => { await api()!.deliverCallback(value); close() }) }}>{busy ? T.working : T.finish}</Button>
      </>}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
        {event?.authorizeUrl
          ? <>
              <a href={event.authorizeUrl} target="_blank" rel="noopener noreferrer" style={signInLinkStyle}>{T.openSignIn} ↗</a>
              <Button variant="outline" onClick={() => {
                void navigator.clipboard?.writeText(event.authorizeUrl!).then(() => {
                  setCopied(true)
                  setTimeout(() => { setCopied(false) }, 2000)
                }).catch(() => {})
              }}>{copied ? T.copied : T.copySignIn}</Button>
            </>
          : <div style={{ ...note(false) }}>{T.preparingSignIn}</div>}
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <Input type="text" inputMode="url" autoCapitalize="off" autoCorrect="off" spellCheck={false} autoFocus value={value}
          placeholder={`${event?.callbackOrigin ?? 'http://127.0.0.1'}/oauth/callback?code=…`}
          onChange={(e) => { setValue(e.currentTarget.value) }} style={{ flex: 1, minWidth: 0 }} />
        <Button variant="outline" onClick={() => {
          void navigator.clipboard?.readText().then((text) => { if (text) setValue(text.trim()) }).catch(() => {})
        }}>{T.pasteCallback}</Button>
      </div>
      {message ? <div role="status" style={{ ...note(message.error), marginTop: 8 }}>{message.text}</div> : null}
    </Modal>
  )
}

// ── Files panel: folder menu → upload here / download as ZIP ───────
type Unregister = () => void
interface DirectoryTarget { sessionId: string; path: string }
interface ContextMenus {
  register(input: {
    id: string; target: 'directory'; order: number
    resolve: (target: DirectoryTarget) => { id: string; label: string; icon?: { key: string }; separatorBefore?: boolean; failureLabel?: string; run: () => void | Promise<void> }[]
  }): Unregister
}
interface Sessions {
  binding(id: string): { session: { projections: { faceOf(key: string): { getSnapshot(): unknown } } } } | undefined
  list: { getSnapshot(): { byId: Record<string, { cwd?: string } | undefined> } }
}

/** The session's working directory (mirrors upstream `sessionDirectory`). */
function sessionDirectory(sessions: Sessions, sessionId: string): string | undefined {
  const live = sessions.binding(sessionId)?.session.projections.faceOf('workingDirectory').getSnapshot()
  return typeof live === 'string' ? live : sessions.list.getSnapshot().byId[sessionId]?.cwd
}

function absoluteDirectory(sessions: Sessions, target: DirectoryTarget): string {
  if (target.path.startsWith('/')) return target.path
  const cwd = sessionDirectory(sessions, target.sessionId) ?? ''
  const relative = target.path.replace(/^(?:\.?\/)+/, '')
  return relative === '' || relative === '.' ? cwd : `${cwd.replace(/\/+$/, '')}/${relative}`
}

const inBrowserStorage = (dir: string): boolean => !isSshWorkspace(dir) && /^(?:\/workspaces|\/root|\/tmp)(?:\/|$)/.test(dir)

export const inject = ['slots']

// ── Settings pages (layout mirrors upstream General Settings) ──
const pageStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 28, width: '100%', minWidth: 0, padding: '8px 0', color: 'var(--dsw-alias-label-primary)' }
const pageTitle: CSSProperties = { margin: '0 0 -4px', fontSize: 18, lineHeight: '28px', fontWeight: 500 }
const groupStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }
const groupTitle: CSSProperties = { margin: 0, fontSize: 13, lineHeight: '22px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }
const card: CSSProperties = { minWidth: 0, padding: '0 16px', border: '0.5px solid var(--dsw-alias-settings-card-stroke)', borderRadius: 'var(--dsw-radius-xl)', background: 'var(--dsw-alias-settings-card-fill)' }

function Group({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  const headingId = `dsh-anywhere-${id}`
  return (
    <section style={groupStyle} aria-labelledby={headingId}>
      <h3 id={headingId} style={groupTitle}>{label}</h3>
      <div style={card}>{children}</div>
    </section>
  )
}

function PrepareLocalVm({ onDone }: { onDone(ready: boolean): void }) {
  const parts = useVmDownloads()
  const [bytes, setBytes] = useState<number>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const finish = useRef(onDone)
  finish.current = onDone
  useEffect(() => {
    void api()!.vmDownloadSize().then(size => {
      if (size === 0) finish.current(true)
      else setBytes(size)
    }, err => setError(errorText(err)))
    // Closing the prompt leaves a confirmed download in the cache, but must
    // never switch the user's workspace when it finishes.
    return () => { finish.current = () => {} }
  }, [])
  if (bytes === undefined && !error) return null
  const size = bytes === undefined ? '' : (bytes / 1e6).toFixed(1) + ' MB'
  const close = () => {
    finish.current = () => {}
    onDone(false)
  }
  const download = async () => {
    setBusy(true)
    setError('')
    try {
      await api()!.prepareVmAssets()
      finish.current(true)
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }
  return <Modal open title={busy ? T.sandboxProgress : zh ? '下载本地 VM？' : 'Download the local VM?'} closeLabel={T.close} onClose={close}
    description={busy
      ? (zh ? '完成后会打开工作区，后台下载则不切换。' : 'The workspace will open when ready. Download in the background to stay in your current workspace.')
      : bytes === undefined ? undefined : zh
      ? `此浏览器需要缓存 ${size} 的 Linux 文件。运行本地命令时才会启动，使用 SSH 无需下载。`
      : `Cache ${size} of Linux files in this browser. Linux starts with your first local command. SSH needs no download.`}
    footer={<>
      <Button variant="outline" onClick={close}>{busy ? (zh ? '在后台下载' : 'Download in background') : T.cancel}</Button>
      {!busy && bytes !== undefined && <Button variant="primary" onClick={download}>
        {zh ? '下载并继续' : 'Download and continue'}
      </Button>}
    </>}>
    {busy ? <LinuxProgress parts={parts} expected={bytes} /> : error ? <p role="alert" style={note(true)}>{error}</p> : undefined}
  </Modal>
}

const vmAssets = createSnapshotStore<Partial<Record<AssetEvent['asset'], AssetEvent>>>({})
const accent = 'var(--dsw-alias-brand-primary-new-colorprimary-new-color)'
const activityTitle: CSSProperties = { ...groupTitle, display: 'flex', alignItems: 'center', gap: 7 }

function useVmDownloads() {
  const assets = useSyncExternalStore(vmAssets.subscribe, vmAssets.getSnapshot)
  return Object.values(assets).filter(part => part.state !== 'cached')
}

function BrowserActivity({ useSessionStatus }: { useSessionStatus: UseSessionStatus }) {
  const parts = useVmDownloads()
  return parts.some(part => part.state === 'loading')
    ? <LinuxProgress parts={parts} />
    : <AppUpdate notice useSessionStatus={useSessionStatus} />
}

function LinuxProgress({ parts, expected }: { parts: AssetEvent[]; expected?: number }) {
  const total = expected ?? parts.reduce((sum, part) => sum + part.total, 0)
  const loaded = Math.min(total, parts.reduce((sum, part) => sum + part.loaded, 0))
  const percent = Math.floor(100 * loaded / total)
  const size = `${(loaded / 1e6).toFixed(1)} / ${(total / 1e6).toFixed(1)} MB`
  return <div className={expected === undefined ? 'browser-notice linux-background' : 'linux-preparing'}>
    {expected === undefined && <div style={{ ...activityTitle, marginBottom: 6 }}>
      <IconDownloadOutlineRegular size={16} aria-hidden="true" />{T.sandboxProgress}
    </div>}
    <div style={{ ...note(false), display: 'flex', justifyContent: 'space-between', fontVariantNumeric: 'tabular-nums', marginBottom: 7 }}>
      <span>{size}</span><span style={{ color: accent, fontWeight: 500 }}>{percent}%</span>
    </div>
    <div role="progressbar" aria-label={T.sandboxProgress} aria-valuenow={percent} aria-valuetext={`${percent}%, ${size}`}
      style={{ height: 5, borderRadius: 8, background: 'var(--dsw-alias-border-l2)' }}>
      <div style={{ width: percent + '%', height: '100%', borderRadius: 'inherit', background: accent }} />
    </div>
  </div>
}

// Use the frame's own collapse state, including manual resizes and the mobile drawer.
function BrowserActivityStyles() {
  return <style>{`
      .browser-notice {
        flex: 1; min-width: 0; box-sizing: border-box; margin: 0 4px 6px; padding: 12px;
        background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2);
        border-radius: var(--dsw-radius-lg); color: var(--dsw-alias-label-primary);
      }
      [data-composer-seat] .browser-notice { display: none }
      :where([data-sidebar-collapsed]) [data-conversation-variant="main"] .browser-notice {
        display: block; flex: none; margin: 0 auto;
        width: min(var(--dsh-composer-card-max-width), calc(100% - 2 * var(--dsh-composer-side-clearance)));
      }
      [data-sidebar-collapsed] [data-slot="sidebar.footer.action"] .browser-notice,
      body:has(.linux-preparing) .browser-notice { display: none }
      @media (prefers-reduced-motion: no-preference) {
        :is(.linux-preparing, .linux-background) [role="progressbar"] > div { transition: width 120ms linear }
      }
  `}</style>
}

const updateTitle = zh ? '有新版本可用' : 'Update ready'
const updateText = zh ? {
  unsupported: IOS_APP ? '请通过 Xcode 安装新版本。' : '此浏览器环境不支持自动更新。',
  checking: '正在检查更新…',
  installing: '正在后台下载更新…',
  current: '已是最新版本',
  failed: '更新失败，当前版本仍可使用。请检查网络连接后重试。',
  ready: '下次打开自动更新。重载会中断任务并断开终端。',
  reloading: '正在保存本地数据并重载…',
  saveFailed: '未能保存本地数据，已取消重载。请重试。',
} : {
  unsupported: IOS_APP ? 'Install updates through Xcode.' : 'Automatic updates are unavailable in this browser.',
  checking: 'Checking for updates…',
  installing: 'Downloading the update in the background…',
  current: 'Up to date',
  failed: 'Update failed. Your current version still works. Check your connection and retry.',
  ready: 'The update will load next time you open the app. Reloading now interrupts running tasks and terminals.',
  reloading: 'Saving local data and reloading…',
  saveFailed: 'Couldn’t save local data. Reload canceled. Please retry.',
}

function ReloadUpdate({ useSessionStatus, saving }: { useSessionStatus: UseSessionStatus; saving: boolean }) {
  const updates = api()!.updates
  const busy = useSessionStatus(sessions => {
    let count = 0
    for (const status of sessions.values()) if (status.running || status.pendingInteraction) count++
    return count
  })
  const [confirm, setConfirm] = useState(false)
  useEffect(() => {
    if (!busy || saving) setConfirm(false)
  }, [busy, saving])
  return <>
    <Button variant="primary" disabled={saving} onClick={() => busy ? setConfirm(true) : void updates.reload()}>
      {saving ? T.working : zh ? '立即重载' : 'Reload now'}
    </Button>
    <Modal open={confirm} tone="warning" title={zh ? '中断任务并重载？' : 'Interrupt tasks and reload?'}
      closeLabel={T.close} onClose={() => setConfirm(false)}
      description={zh
        ? `${busy} 个会话正在运行或等待你的操作。现在重载会中断这些任务并断开终端连接。`
        : `${busy} ${busy === 1 ? 'session is' : 'sessions are'} running or waiting for your input. Reloading interrupts these tasks and disconnects terminals.`}
      footer={<>
        <Button variant="outline" onClick={() => setConfirm(false)}>{T.cancel}</Button>
        <Button variant="primary" disabled={saving} onClick={updates.reload}>{zh ? '仍要重载' : 'Reload anyway'}</Button>
      </>} />
  </>
}

function AppUpdate({ useSessionStatus, notice = false }: { useSessionStatus: UseSessionStatus; notice?: boolean }) {
  const updates = api()!.updates
  const { phase, build, available, dismissed } = useSyncExternalStore(updates.subscribe, updates.getSnapshot)
  if (notice && (!available || dismissed)) return null
  const saving = phase === 'reloading'
  const action = available
    ? <ReloadUpdate useSessionStatus={useSessionStatus} saving={saving} />
    : phase !== 'unsupported' && <Button variant="outline" disabled={phase === 'checking' || phase === 'installing'} onClick={updates.check}>
        {zh ? '检查更新' : 'Check for updates'}
      </Button>
  const status = <div role="status" style={note(phase === 'failed' || phase === 'saveFailed')}>
    {notice && phase === 'ready' ? (zh ? '重载会断开终端连接' : 'Reloading disconnects terminals') : updateText[phase]}
  </div>
  if (!notice) {
    const version: CSSProperties = { ...note(false), fontFamily: 'var(--ds-font-family-code)' }
    return <div style={{ padding: '16px 0', display: 'grid', gap: 8 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div>
          <div style={title}>DSH Anywhere <code style={version}>{build}</code></div>
          {available && <div style={note(false)}>{zh ? '待启用版本 ' : 'Ready to use '}<code style={version}>{available}</code></div>}
        </div>
        {action}
      </div>
      {status}
    </div>
  }
  return <section aria-label={updateTitle} className="browser-notice">
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
        <span style={{ display: 'flex', color: accent }}><IconRefreshOutlineRegular size={19} /></span>
        <div>
          <div style={groupTitle}>{updateTitle}</div>
          {status}
        </div>
      </div>
      <div style={{ display: 'flex', gap: 4, marginInlineStart: 'auto' }}>
        <Button variant="ghost" disabled={saving} onClick={updates.dismiss}>{zh ? '稍后' : 'Later'}</Button>
        {action}
      </div>
    </div>
  </section>
}

function NetworkSection() {
  const [prefs, setPrefs] = useState<HostPreferencesStatus | null>(null)
  const [ts, setTs] = useTailscaleStatus()
  const [et, setEt] = useEasyTierStatus()
  useEffect(() => {
    void api()?.getPreferences().then(setPrefs, () => {})
  }, [])

  return (
    <div style={pageStyle}>
      <h2 style={pageTitle}>{T.network}</h2>
      <Group id="egress" label={T.egressGroup}>
        {IOS_APP ? <Row last heading={zh ? '本机直连' : 'On this iPhone'}
          description={zh ? '公网请求由这台 iPhone 发出。沙箱、账号服务和公网 SSH 使用 App 内置的 Wisp，不会转到公共代理。'
            : 'Public connections originate on this iPhone. The sandbox, account services and public SSH use the built-in Wisp server.'} />
          : <>
            <EgressRow prefs={prefs} onSaved={setPrefs} ts={ts} et={et} />
            {prefs?.networkBackend === 'tailscale' ? <TailscaleExitNodeRow ts={ts} setTs={setTs} /> : null}
            <WispProxyRow prefs={prefs} onSaved={setPrefs} last />
          </>}
      </Group>
      <Group id="private-networks" label={T.meshGroup}>
        <TailscaleRow ts={ts} setTs={setTs} />
        <EasyTierRow et={et} setEt={setEt} last />
      </Group>
    </div>
  )
}

function HostsSection() {
  const [ts] = useTailscaleStatus()
  return (
    <div style={pageStyle}>
      <h2 style={pageTitle}>{T.hosts}</h2>
      <Group id="dsh-instances" label={zh ? 'DSH 实例' : 'DSH instances'}>
        <Row last heading={zh ? '连接已有的 dsh web' : 'Connect to an existing dsh web server'}
          description={zh ? '在新标签页使用目标实例的模型、会话和工作区。' : 'Use its models, sessions and workspaces in a new tab.'}>
          <ConnectInstance placement="settings" />
        </Row>
      </Group>
      <Group id="remote-hosts" label={T.remoteGroup}><RemoteHostsGroup ts={ts} /></Group>
      <Group id="sandbox" label={T.sandboxGroup}><SandboxRow /></Group>
    </div>
  )
}

const dataItems = 'settings.general.group.data.item'

function DataSection({ renderSlot }: { renderSlot(name: typeof dataItems, props: object): ReactNode }) {
  return (
    <div style={pageStyle}>
      <h2 style={pageTitle}>{T.data}</h2>
      <Group id="data" label={T.dataGroup}>
        <style>{`[data-slot="${dataItems}"] > [data-slot-item] + [data-slot-item] > :first-child {
          border-top: 0.5px solid var(--dsw-alias-border-l2);
        }`}</style>
        {renderSlot(dataItems, {})}
      </Group>
      <Group id="storage" label={T.storageGroup}><DataRows /></Group>
    </div>
  )
}

const localVm = zh ? '本地 VM' : 'Local VM'
const unavailableHost = zh ? '主机不可用' : 'Unavailable host'

function useHosts() {
  const [hosts, setHosts] = useState<RemoteHostConfig[]>([])
  useEffect(() => {
    const refresh = () => void api()!.remoteHosts!.list().then(setHosts)
    refresh()
    window.addEventListener('dsh-browser:hosts-changed', refresh)
    return () => window.removeEventListener('dsh-browser:hosts-changed', refresh)
  }, [])
  return hosts
}

function workspaceLabel(path: string) {
  if (!isSshWorkspace(path)) return
  const target = api()!.remoteHosts!.binding(path)
  return target ? 'SSH · ' + target.label + ' · ' + target.cwd : unavailableHost
}

const WorkspacePath = createContext<string | undefined>(undefined)

function WorkspaceHost({ path, onClick, children }: { path?: string; onClick(): void; children: ReactNode }) {
  const hosts = useHosts()
  const remote = isSshWorkspace(path)
  const target = remote && path ? api()!.remoteHosts!.binding(path) : null
  const name = remote ? hosts.find(h => h.id === target?.id)?.label ?? unavailableHost : localVm
  const Icon = remote ? IconTerminalOutlineRegular : IconWindowOutlineRegular
  return <WorkspacePath.Provider value={path}>
    <button type="button" className="workspace-host" onClick={onClick}
    title={workspaceLabel(path ?? '') ?? localVm} aria-label={(zh ? '工作区主机 · ' : 'Workspace host · ') + name}>
    <style>{'.workspace-host{order:1;display:flex;align-items:center;gap:5px;min-width:26px;max-width:min(30%,180px);height:28px;border:0;border-radius:7px;padding:0 6px;cursor:pointer;font:inherit;font-size:13px;color:inherit;background:none}.workspace-host:hover{background:#8882}.workspace-host svg{flex:none}.workspace-host span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}@media(max-width:480px){.workspace-host span{display:none}}'}</style>
    <Icon size={16} /><span>{name}</span>
    </button>
    {children}
  </WorkspacePath.Provider>
}

interface PickerProps {
  open: boolean
  busy: boolean
  listDirectory(path?: string, signal?: AbortSignal): Promise<unknown>
  create: { directory(path: string, name: string): Promise<string> }
  onOpen(path: string): void
  onClose(): void
  headerAction?: ReactNode
}
type WorkspacePickerProps = PickerProps & { Browser: ComponentType<PickerProps> }

function WorkspaceDirectory(props: WorkspacePickerProps) {
  return props.open ? <HostDirectory {...props} /> : null
}

function HostDirectory({ Browser, ...props }: WorkspacePickerProps) {
  const selectedPath = useContext(WorkspacePath)
  const ssh = api()!.remoteHosts!
  const hosts = useHosts()
  const current = selectedPath ? ssh.binding(selectedPath) : null
  const [host, setHost] = useState(current?.id ?? '')
  const [local, setLocal] = useState<{ path?: string } | null>(null)
  const [editor, setEditor] = useState<HostFormDraft | null>(null)
  const [error, setError] = useState('')
  const [opening, setOpening] = useState(false)
  const [lifetime] = useState(() => new AbortController())
  useEffect(() => () => lifetime.abort(), [lifetime])
  const busy = opening || props.busy
  const list = useCallback((path?: string, signal?: AbortSignal) =>
    ssh.directory(host, path ?? (current?.id === host ? current.cwd : undefined), signal),
  [host, current?.id, current?.cwd, ssh])
  const open = async (path: string) => {
    if (!host) {
      setLocal({ path })
      return
    }
    setOpening(true)
    setError('')
    try {
      const result = await ssh.workspace(host, path, lifetime.signal)
      if (!lifetime.signal.aborted) props.onOpen(result)
    } catch (err) {
      setError(String(err))
      setOpening(false)
    }
  }
  const Icon = host ? IconTerminalOutlineRegular : IconWindowOutlineRegular
  const selector = <div style={{ display: 'flex', alignItems: 'center', gap: 6, maxWidth: '49%', marginRight: 10 }}>
    <Icon size={16} />
    <select aria-label={zh ? '选择主机' : 'Choose host'} value={host} disabled={busy}
      style={{ ...selectStyle, width: 'auto', minWidth: 0, maxWidth: '100%', fontSize: 13 }}
      onChange={event => {
        setError('')
        const id = event.currentTarget.value
        if (id === 'add') setEditor(emptyDraft())
        else if (id === '') setLocal({})
        else setHost(id)
      }}>
      <option value="">{localVm}</option>
      {host && !hosts.some(h => h.id === host) && <option value={host} disabled>{unavailableHost}</option>}
      {hosts.map(h => <option key={h.id} value={h.id}>{h.label}</option>)}
      <option value="add">＋ {T.addHost}</option>
    </select>
    {error && <span role="alert" style={note(true)}>{error}</span>}
  </div>
  return <>
    <Browser {...props} key={host} busy={busy} headerAction={selector} onOpen={open}
      listDirectory={host ? list : props.listDirectory}
      create={host ? { ...props.create, directory: (path, name) => ssh.createDirectory(host, path, name) } : props.create} />
    {local && <PrepareLocalVm onDone={ready => {
      setLocal(null)
      if (!ready) return
      if (local.path) props.onOpen(local.path)
      else setHost('')
    }} />}
    {editor && <HostEditor initial={editor} close={() => setEditor(null)} saved={() => {
      setHost(editor.id)
      setEditor(null)
    }} />}
  </>
}

interface SshSessionProps {
  sessionId: string
  useSessions<T>(select: (s: { byId: Record<string, { cwd: string; blank: boolean; projectionValues?: { agentPreset?: string } }> }) => T): T
}

function SshTerminal({ path, close }: { path: string; close(): void }) {
  const container = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState('')
  useEffect(() => {
    const ac = new AbortController()
    void api()!.remoteHosts!.terminal(path, container.current!, ac.signal)
      .then(() => setStatus(zh ? '已断开' : 'Disconnected'), err => { if (!ac.signal.aborted) setStatus(String(err)) })
    return () => ac.abort()
  }, [path])
  return <>
    <div ref={container} style={{ background: '#000', height: '45vh', width: '100%', padding: 6 }} />
    {status && <p role="status">{status}</p>}
    <Button variant="outline" onClick={close}>{zh ? '断开终端' : 'Disconnect terminal'}</Button>
  </>
}

interface ComposerBlocks {
  set(id: string, block: { reason: string } | undefined): void
  storeFor(id: string): { getSnapshot(): { reason: string } | undefined }
}

function useSshBinding(path: string, open: boolean) {
  const ssh = api()!.remoteHosts!
  const [target] = useState(() => ssh.binding(path))
  const [state, setState] = useState({ current: undefined as RemoteHostConfig | undefined, stale: false, missingSecret: false })
  useEffect(() => {
    let active = true
    const refresh = async () => {
      const list = await ssh.list()
      const host = list.find(h => h.id === target?.id)
      const valid = !!host && await ssh.target(path).then(() => true, () => false)
      const missing = !!host && host.authMethod !== 'tailscale' && !await ssh.credentialScope(host.id)
      if (active) {
        setState({ current: valid ? host : undefined, stale: !valid, missingSecret: missing })
      }
    }
    void refresh()
    window.addEventListener('dsh-browser:hosts-changed', refresh)
    return () => {
      active = false
      window.removeEventListener('dsh-browser:hosts-changed', refresh)
    }
  }, [path, target, open])
  return { target, ...state }
}

function SshEnvironment({ path }: { path: string }) {
  const { target, current, stale } = useSshBinding(path, false)
  const { copied, onCopy } = useClipboardCopy(target?.cwd ?? '')
  const copy = copied ? T.copied : zh ? '复制远程目录' : 'Copy remote directory'
  const name = stale || !target ? unavailableHost : current?.label ?? target.label
  return <div data-session-panel-row="">
    <span data-row-part="body">
      <span data-row-part="icon" aria-hidden="true"><IconTerminalOutlineRegular size={16} /></span>
      <span data-row-part="lines">
        <span data-row-part="content" title={name}>SSH · {name}</span>
        {target && <span data-row-part="detail" title={target.cwd}>{target.cwd}</span>}
      </span>
    </span>
    {current && <span data-row-part="trailing">
      <Tooltip label={copy} side="left" portal>
        <button type="button" aria-label={copy} onClick={onCopy}
          style={{ background: 'none', color: 'inherit', border: 0, display: 'flex', padding: 5, cursor: 'pointer' }}>
          {copied ? <IconCheckOutlineRegular size={16} /> : <IconCopyOutlineRegular size={16} />}
        </button>
      </Tooltip>
    </span>}
  </div>
}

function SshWorkspace({ session, path, blank, blocks }: { session: string; path: string; blank: boolean; blocks: ComposerBlocks }) {
  const ssh = api()!.remoteHosts!
  const [folder, setFolder] = useState<{ path: string[]; items: string[] } | null>(null)
  const [terminal, setTerminal] = useState(false)
  const [editor, setEditor] = useState<HostFormDraft | null>(null)
  const [open, setOpen] = useState(false)
  const [output, setOutput] = useState('')
  const [controller, setController] = useState<AbortController | null>(null)
  const { busy, message, run } = useAction()
  useEffect(() => () => controller?.abort(), [controller])
  const close = () => { controller?.abort(); setTerminal(false); setOpen(false) }
  const { target, current, stale, missingSecret } = useSshBinding(path, open)
  const unavailable = zh ? '主机已删除或配置已更改' : 'Host deleted or configuration changed'
  const credentials = zh ? '请编辑主机，重新输入 SSH 凭据。' : 'Edit this host to enter SSH credentials again.'
  const hostName = !target || stale ? unavailableHost : current?.label ?? target.label
  const label = target ? 'SSH · ' + hostName + ' · ' + target.cwd : unavailable
  const reason = !target || stale ? unavailable : missingSecret ? credentials : undefined
  useEffect(() => {
    if (!reason) return
    const block = { reason }
    blocks.set(session, block)
    return () => {
      if (blocks.storeFor(session).getSnapshot() === block) blocks.set(session, undefined)
    }
  }, [blocks, session, reason])
  const edit = (host: RemoteHostConfig) => setEditor(emptyDraft({ ...host, port: String(host.port) }))
  const quote = (path: string[]) => "'./" + path.join('/').replaceAll("'", "'\\''") + "'"
  const browse = (path: string[]) => execute("cd " + quote(path) + " || exit 1\n"
    + 'for f in * .[!.]* ..?*; do [ -L "$f" ] && continue; '
    + 'if [ -d "$f" ]; then printf "%s/\\0" "$f"; elif [ -f "$f" ]; then printf "%s\\0" "$f"; fi; done', path)
  const execute = (command: string, segments?: string[]) => {
    const ac = new AbortController()
    setController(ac)
    run(async () => {
      const result = await ssh.run(path, command, ac.signal)
      if (result.exitCode) throw new Error(result.stderr || 'Exit ' + result.exitCode)
      if (segments) {
        const items = result.stdout.split('\0').filter(item => /^[^/]+\/?$/.test(item) && item !== '../' && item !== './')
        setFolder({ path: segments, items })
        setOutput('')
      } else {
        setOutput(result.stdout + result.stderr || (zh ? '无输出' : 'No output'))
      }
    })
  }
  if (blank && !reason) return null
  return <>
    <style>{`
      /* Reserve space for the other controls until PermissionSelect collapses to its icon. */
      .ssh-target { max-width: min(280px, 100cqw - 360px); overflow: hidden; white-space: nowrap; text-overflow: ellipsis }
      .ssh-target-short { display: none }
      @container (max-width: 560px) {
        .ssh-target-full { display: none }
        .ssh-target-short { display: inline }
      }
      @container (max-width: 460px) {
        .ssh-target { max-width: min(180px, 100cqw - 236px) }
      }
      @container (max-width: 300px) {
        .ssh-target { max-width: none }
        .ssh-target-short { display: none }
        .ssh-target::before { content: 'SSH' }
      }
    `}</style>
    <Button variant="outline" title={label} aria-label={label} onClick={() => setOpen(true)}>
      <span className="ssh-target">
        <span className="ssh-target-full">{label}</span>
        <span className="ssh-target-short">{hostName}</span>
      </span>
    </Button>
    <Modal open={open} title={zh ? 'SSH 工作区' : 'SSH workspace'} closeLabel={T.close} onClose={close}
      className="ssh-workspace" contentClassName="ssh-workspace-content"
      description={blank
        ? (zh ? '命令以远程账号权限执行。首次发送后，任务将固定使用所选主机和目录。' : 'Commands run as your remote account. The first message locks the host and directory for this task.')
        : (zh ? '此任务的主机和目录已固定。切换主机请新建任务。' : 'This task has a fixed host and directory. Start a new task to switch hosts.')}
      footer={<Button variant="outline" onClick={close}>{busy ? T.cancel : T.close}</Button>}>
      <style>{'.ssh-workspace[role=dialog]{width:min(720px,100%);max-height:100%}.ssh-workspace .ssh-workspace-content{min-height:0;overflow:auto;overflow-wrap:anywhere}.ssh-workspace button{max-width:100%}'}</style>
      {message && <p role="alert" style={note(true)}>{message.text}</p>}
      {busy && <div role="status" style={desc}>{T.working}</div>}
      {target && !terminal && <div style={{ display: 'grid', gap: 8, marginBottom: 12, justifyItems: 'start' }}>
        {stale ? <div role="alert" style={note(true)}>{unavailable}</div> : current && <>
          <div style={title}>{current.label} · {hostLine(current)}</div>
          <code>{target.cwd}</code>
          {missingSecret && <>
            <div role="alert">{credentials}</div>
            <Button variant="outline" onClick={() => edit(current)}>{T.editHost}</Button>
          </>}
        </>}
      </div>}
      {!target || stale || missingSecret ? null : terminal ? <SshTerminal path={path} close={() => setTerminal(false)} /> : <>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <Button variant="outline" disabled={busy} onClick={() => browse([])}>{zh ? '文件' : 'Files'}</Button>
        <Button variant="outline" disabled={busy} onClick={() => execute('git --no-pager diff --no-ext-diff HEAD -- .')}>Git Diff</Button>
        <Button variant="outline" disabled={busy} onClick={() => setTerminal(true)}>{zh ? 'SSH 终端' : 'SSH terminal'}</Button>
        </div>
        {folder && <div style={{ maxHeight: '22vh', overflow: 'auto', marginTop: 8 }}>
          <div style={desc}>./{folder.path.join('/')}</div>
          {folder.path.length > 0 && <Button variant="outline" disabled={busy}
            onClick={() => browse(folder.path.slice(0, -1))}>{zh ? '上级目录' : 'Parent directory'}</Button>}
          {folder.items.map(name => <div key={name}>
            <Button variant="outline" disabled={busy} onClick={() => name.endsWith('/')
              ? browse([...folder.path, name.slice(0, -1)])
              : execute('head -c 65536 ' + quote([...folder.path, name]))}>{name}</Button>
          </div>)}
          <div style={desc}>{zh ? '文本预览最多 64 KiB，不列出符号链接。' : 'Text previews show up to 64 KiB. Symlinks are hidden.'}</div>
        </div>}
        <pre style={{ whiteSpace: 'pre-wrap', maxHeight: '32vh', overflow: 'auto' }}>{output}</pre>
      </>}
    </Modal>
    {editor && <HostEditor initial={editor} existing={current}
      close={() => setEditor(null)} saved={() => setEditor(null)} />}
  </>
}

function HapticsRow() {
  const [enabled, setEnabled] = useState(hapticsEnabled)
  const label = zh ? '触觉反馈' : 'Haptic feedback'
  return <Row last heading={label} description={zh
    ? '审批请求、扫码确认和工作区导入结果'
    : 'Feel taps for approval requests, recognized sign-in codes and workspace import results.'}>
    <Switch label={label} checked={enabled} onChange={next => {
      setHaptics(next)
      setEnabled(next)
    }} />
  </Row>
}

function ApprovalFeedback({ sessionId, useSessionStatus }: { sessionId: SessionId; useSessionStatus: UseSessionStatus }) {
  const key = useSessionStatus(sessions => {
    const pending = sessions.get(sessionId)?.pendingInteraction
    return pending?.kind === 'approval' ? pending.key : undefined
  })
  // Seed from the mounted session so revisiting an open request stays quiet.
  const last = useRef({ sessionId, key })
  useEffect(() => {
    if (key && last.current.sessionId === sessionId && key !== last.current.key) void feedback('approval')
    if (key || last.current.sessionId !== sessionId) last.current = { sessionId, key }
  }, [sessionId, key])
  return null
}

export function apply(ctx: Context): void {
  const slots = (ctx as unknown as { slots: {
    inject(name: string, register: () => (() => void) | Generator<() => void>): void
    register(options: Record<string, unknown>, component: (props: never) => ReactNode): () => void
  } }).slots

  // Between General (0) and Models (10). The Data page owns the upstream
  // item slot so the original preferences, actions and dialogs stay live.
  const sections = [
    { id: 'network', order: 5, label: T.network, page: NetworkSection, icon: IconGlobeOutlineMedium },
    { id: 'hosts', order: 6, label: T.hosts, page: HostsSection, icon: IconTerminalOutlineMedium },
    { id: 'data', order: 7, label: T.data, page: DataSection, icon: IconDatabaseOutlineMedium },
  ]
  slots.inject('settings.section', function* () {
    for (const { id, order, label, page } of sections) {
      yield slots.register({
        name: 'settings.section', id, order, label: () => label,
        ...(id === 'data' && { children: { [dataItems]: { kind: 'list', scope: 'root' } } }),
      }, page)
    }
  })
  slots.inject('settings.section.icon', function* () {
    for (const { id, icon: Icon } of sections) {
      yield slots.register({ name: 'settings.section.icon', id }, ({ size }: { size: number }) => <Icon size={size} />)
    }
  })
  slots.inject('settings.general.group.updates.item', () => slots.register({
    name: 'settings.general.group.updates.item', id: 'browser-update', order: 110,
  }, AppUpdate))
  if (hasNative) {
    slots.inject('settings.general.group.interaction.item', () => slots.register({
      name: 'settings.general.group.interaction.item', id: 'ios-haptics', order: 100,
    }, HapticsRow))
    slots.inject('conversation.input.dock', () => slots.register({
      name: 'conversation.input.dock', id: 'ios-approval-feedback',
    }, ApprovalFeedback))
  }

  slots.inject('conversation.session.panel.environment.row', () => slots.register({
    name: 'conversation.session.panel.environment.row', id: 'browser-ssh-target', order: 0,
  }, ({ sessionId, useSessions }: SshSessionProps) => {
    const path = useSessions(s => s.byId[sessionId]?.cwd)
    return path && isSshWorkspace(path) ? <SshEnvironment key={path} path={path} /> : null
  }))
  slots.inject('conversation.input.left', () => slots.register({
    name: 'conversation.input.left', id: 'browser-ssh-workspace',
  }, ({ sessionId, useSessions }: SshSessionProps) => {
    const summary = useSessions(s => s.byId[sessionId])
    return summary && summary.projectionValues?.agentPreset !== 'chat' && isSshWorkspace(summary.cwd)
      ? <SshWorkspace key={sessionId + summary.cwd} session={sessionId} path={summary.cwd} blank={summary.blank}
      blocks={ctx.get('conversation').blocks} /> : null
  }))
  slots.inject('shell.overlay', function* () {
    yield slots.register({ name: 'shell.overlay', id: 'dsh-browser-finish-sign-in' }, FinishSignInModal)
    yield slots.register({ name: 'shell.overlay', id: 'browser-activity-styles' }, BrowserActivityStyles)
  })
  slots.inject('conversation.input.dock', () => slots.register({ name: 'conversation.input.dock', id: 'browser-activity' }, BrowserActivity))
  slots.inject('sidebar.footer.action', () => slots.register({ name: 'sidebar.footer.action', id: 'browser-activity' },
    ({ wide, useSessionStatus }: { wide: boolean; useSessionStatus: UseSessionStatus }) =>
      <div style={{ width: '100%', minWidth: 0 }}>
        <BrowserActivity useSessionStatus={useSessionStatus} />
        <ConnectInstance placement={wide ? 'sidebar' : 'rail'} />
      </div>))
  slots.inject('contextMenu.icon', function* () {
    yield slots.register({ name: 'contextMenu.icon', key: 'dsh-browser.upload' }, IconUploadOutlineRegular)
    yield slots.register({ name: 'contextMenu.icon', key: 'dsh-browser.download' }, IconDownloadOutlineRegular)
  })

  const injectServices = (ctx as unknown as {
    inject(deps: readonly string[], callback: (inner: Context) => void): void
  }).inject.bind(ctx)

  injectServices(['contextMenus', 'sessions', 'workspaces'], (localCtx) => {
    const { contextMenus, sessions } = localCtx as unknown as { contextMenus: ContextMenus; sessions: Sessions }
    workspaces = (localCtx as unknown as { workspaces: Workspaces }).workspaces
    const effect = (localCtx as unknown as { effect(fn: () => () => void, label: string): void }).effect.bind(localCtx)
    effect(() => contextMenus.register({
      id: 'dsh-browser.directory-transfer', target: 'directory', order: 800,
      resolve: (target) => {
        const dir = absoluteDirectory(sessions, target)
        if (!inBrowserStorage(dir)) return []
        const name = dir.split('/').filter(Boolean).at(-1) ?? 'folder'
        return [
          {
            id: 'upload', label: T.menuUpload, icon: { key: 'dsh-browser.upload' }, separatorBefore: true, failureLabel: T.menuOutside,
            run: async () => {
              const files = await pickFiles()
              if (files.length > 0) await api()!.importIntoWorkspace(files, dir)
              window.dispatchEvent(new Event(STORAGE_CHANGED))
            },
          },
          {
            id: 'download', label: T.menuDownload, icon: { key: 'dsh-browser.download' },
            run: async () => { downloadBlob((await api()!.exportWorkspaceZip(dir)).blob, `${name}.zip`) },
          },
        ]
      },
    }), 'dsh-browser: directory upload/download')
  })

  const browser = api()
  if (browser === undefined) return
  Object.assign(browser, { WorkspaceDirectory, WorkspaceHost, workspaceLabel, PrepareLocalVm })
  // On iPhone, keep instance management in the sidebar and Hosts settings.
  if (!IOS_APP) Object.assign(browser, { ConnectInstance })
  const effect = (ctx as unknown as { effect(fn: () => () => void, label: string): void }).effect.bind(ctx)
  const stop = browser.onEvent((event) => {
    if (event.event === 'vm-asset') vmAssets.update(assets => { assets[event.asset] = event })
    // Only a rewritten (non-loopback page) callback needs the paste step.
    if (event.event === 'account-sign-in-started' && event.rewritten) {
      pending.set({ callbackOrigin: event.callbackOrigin })
    }
  })
  effect(() => stop, 'dsh-browser: browser events')

  const onAccountChange = (ctx as unknown as {
    on(event: string, listener: (snapshot: { view?: { attempt?: { phase?: string; authorizeUrl?: string } } }) => void): () => void
  }).on('account-ui/change', (snapshot) => {
    const attempt = snapshot?.view?.attempt
    if (attempt?.authorizeUrl) pending.setAuthorizeUrl(attempt.authorizeUrl)
    else if (attempt && ['succeeded', 'failed', 'expired', 'cancelled'].includes(attempt.phase ?? '')) pending.set(null)
  })
  effect(() => onAccountChange, 'dsh-browser: sign-in authorize url')
}
