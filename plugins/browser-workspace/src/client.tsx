/**
 * Client face of `@dsh-browser/browser-workspace`: dsh-browser's browser-only features rendered
 * through the upstream UI's own slots and primitives, so they look and behave like the rest of
 * Settings instead of floating over the app.
 *
 * - General → Data: upload a ZIP as a new workspace, export a workspace as ZIP, clear this
 *   browser's data.
 * - General → Network: Wisp proxy server (default public egress) and the optional Tailscale overlay.
 * - General → Remote hosts: run the UI against a `dsh web` on another machine over SSH.
 * - Overlay: when a sign-in redirect lands on a loopback address nothing listens on (GitHub Pages,
 *   Home Screen app), a native modal asks for that address and finishes the sign-in.
 *
 * Talks to the page API the dsh-browser bootstrap installs as `window.__DSH_BROWSER__`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { Button, IconDownloadOutlineRegular, IconUploadOutlineRegular, Input, Menu, Modal, SegmentedControl, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useEffect, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'

interface StorageStatus { backend: 'opfs'; usage: { files: number; directories: number; bytes: number } | null; persisted: boolean | null }
interface VmStatus {
  support: { ok: boolean; problems: string[] }
  sandboxEnabled: boolean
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
type RemoteTransportKind = 'wisp' | 'tailscale'
type RemoteAuthMethod = 'tailscale' | 'password' | 'privateKey'
type RemoteDshMode = 'managed' | 'attachOnly'
interface RemoteHostConfig {
  id: string
  label: string
  transport: RemoteTransportKind
  wispUrl?: string
  host: string
  port: number
  username: string
  authMethod: RemoteAuthMethod
  mode: RemoteDshMode
  launchCommand?: string
  remotePort?: number
  workingDirectory?: string
  hostKeyType?: string
  hostKeyFingerprint?: string
}
interface RemoteHostSecret {
  password?: string
  privateKeyPem?: string
  passphrase?: string
  attachToken?: string
}
interface RemoteLinkStatus {
  phase: string
  hostId: string
  hostLabel: string
  detail: string
  error: string | null
  sharedInstanceConflict: boolean
  hostKeyType: string | null
  hostKeyFingerprint: string | null
}
type ActiveHostRef = { kind: 'local' } | { kind: 'remote'; hostId: string }
interface SignInEvent { event: 'account-sign-in-started'; callbackOrigin: string; rewritten: boolean }
type NetworkBackendKind = 'wisp' | 'tailscale' | 'easytier'
interface HostPreferencesStatus {
  networkBackend: NetworkBackendKind
  wispUrl: string | null
  effectiveWispUrl: string
  defaultWispUrl: string
}
interface BrowserApi {
  getPreferences(): Promise<HostPreferencesStatus>
  setPreferences(patch: { networkBackend?: NetworkBackendKind; wispUrl?: string | null }): Promise<HostPreferencesStatus>
  hostMode?: 'local' | 'remote'
  activeHost?: ActiveHostRef
  switchHost?: (ref: ActiveHostRef) => void
  storageStatus(): Promise<StorageStatus>
  vmStatus(): Promise<VmStatus>
  tailscale?: {
    getStatus(): Promise<TailscaleStatus>
    start(cfg?: { controlURL?: string; authKey?: string; hostname?: string }): Promise<TailscaleStatus>
    login(): Promise<{ ok: true }>
    logout(): Promise<{ ok: true }>
    setPrefs(prefs: { exitNodeId?: string; routeAll?: boolean }): Promise<TailscaleStatus>
    onEvent(listener: (evt: { event: string; status?: TailscaleStatus }) => void): () => void
  }
  remoteHosts?: {
    list(): Promise<RemoteHostConfig[]>
    save(host: RemoteHostConfig): Promise<RemoteHostConfig>
    delete(hostId: string): Promise<{ deleted: true }>
    setSecret(hostId: string, secret: RemoteHostSecret | null, persist?: boolean): Promise<{ saved: true }>
    getSecret(hostId: string): Promise<RemoteHostSecret | null>
    getLinkStatus(): RemoteLinkStatus | null
    onLinkStatus?(listener: (status: RemoteLinkStatus) => void): () => void
    restartManaged(): Promise<void>
  }
  resetStorage(): Promise<unknown>
  readFile(path: string): Promise<Uint8Array | null>
  exportWorkspaceZip(dir?: string): Promise<{ blob: Blob; files: number }>
  importIntoWorkspace(files: readonly File[], dir?: string): Promise<{ imported: number; skipped: number }>
  deliverCallback(href: string): Promise<void>
  onEvent(listener: (event: SignInEvent) => void): () => void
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
      import: '上传工作区', importDesc: '把 ZIP 压缩包解压为新的工作区。也可在文件面板中右键任意文件夹上传文件。', importBtn: '上传',
      imported: (name: string) => `已创建工作区 ${name}`,
      export: '导出工作区', exportDesc: '把一个工作区下载为 ZIP。也可在文件面板中右键任意文件夹下载。', exportBtn: '导出', noWorkspaces: '没有可导出的工作区',
      resetTitle: '清空浏览器数据？', resetBody: '此操作无法撤销。建议先导出工作区。', cancel: '取消', confirmReset: '清空并重新加载',
      finishTitle: '完成 DeepSeek 登录', finishBody: '点击下方“打开 DeepSeek 登录页”（或复制链接到 Safari 打开）并完成授权；跳转到一个无法打开的 127.0.0.1:… 页面后，复制地址栏链接粘贴到下面（有无 http:// 均可）。',
      openSignIn: '打开 DeepSeek 登录页', copySignIn: '复制登录链接', copiedSignIn: '已复制', pasteCallback: '粘贴', preparingSignIn: '正在准备登录链接…',
      finish: '完成登录', close: '关闭', working: '处理中…',
      menuUpload: '上传文件到此处', menuDownload: '下载为 ZIP', menuUploaded: (n: number) => `已上传 ${String(n)} 个文件`, menuOutside: '只能对工作区或浏览器存储中的文件夹操作',
      jspiTitle: '当前浏览器不支持内置 Linux 沙箱',
      jspiBody: '工作区文件系统与终端依赖 WebAssembly JSPI。请升级到 Chrome / Edge 137+、Firefox 153+ 或 Safari / iOS 27+ 以使用完整功能。',
      gotIt: '知道了',
      networkGroup: '网络',
      backendTitle: '公网出口',
      backendWisp: 'Wisp',
      backendTailscale: 'Tailscale',
      backendEasytier: 'EasyTier',
      backendWispDesc: '浏览器与沙箱的公网流量经由 Wisp 代理转发，无需加入任何私有网络。',
      backendTailscaleDesc: '公网流量经由 Tailscale Exit Node 转发；tailnet 内网地址始终直连 Tailscale。',
      backendEasytierDesc: 'EasyTier 组网后端尚未实现。',
      backendEasytierTitle: '尚未实现',
      wispTitle: 'Wisp 代理服务器',
      wispDesc: '浏览器无法直连的请求及沙箱网络会通过此代理转发。',
      wispDefault: '默认', wispLocal: '本地', wispCustom: '自定义',
      wispLocalHint: `在本机运行 ${WISP_LOCAL_COMMAND}，然后经 ${WISP_LOCAL_URL} 连接。`,
      wispSave: '保存',
      wispSaved: '已保存 Wisp 代理地址',
      wispLocalDone: '已切换到本地 Wisp 代理',
      wispResetDone: '已恢复默认 Wisp 代理节点',
      tsTitle: 'Tailscale 网络',
      tsDesc: '连接你的 Tailscale tailnet，访问局域网/远程主机、Exit Node 出口及远程 SSH 后端。',
      tsConnect: '连接 Tailscale',
      tsSignIn: '登录',
      tsLogout: '退出登录',
      tsAuthKeyPlaceholder: '可选：预授权密钥 tskey-auth-…',
      tsControlPlaceholder: '可选：自定义 Control URL（默认官方）',
      tsOpenLogin: '打开 Tailscale 授权页',
      tsExitTitle: '出口节点 (Exit Node)',
      tsExitDesc: '公网出口选择 Tailscale 时，浏览器与沙箱的公网流量经由选定的 Exit Node 转发。',
      tsExitNone: '不使用（仅直连与 tailnet 内网）',
      tsExitRequired: '请选择一个 Exit Node，否则公网流量仍走 Wisp',
      tsLocked: '另一个标签页已占用 Tailscale 节点，请关闭其他标签页后重试。',
      sandboxGroup: 'Linux 沙箱',
      sandboxTitle: '启用 Linux 沙箱',
      sandboxDescOff: '聊天与工作区文件仍可使用；Bash、Python、ffmpeg 与终端需要沙箱。',
      sandboxDescIdle: '首次使用时启动，约需 20–40 秒。',
      sandboxDescRunning: (ms: number) => `运行中，启动耗时 ${String(Math.round(ms / 100) / 10)} 秒。`,
      sandboxUnsupported: (problems: string) => `当前浏览器无法运行沙箱：${problems}`,
      remoteGroup: '远程主机',
      activeHostTitle: '当前后端',
      activeLocal: '本地浏览器沙箱 (OPFS + Linux VM)',
      switchToLocal: '切换回本地',
      restartManaged: '重启托管 DSH',
      savedHostsTitle: '已保存的远程主机',
      savedHostsDesc: '通过 Tailscale SSH 连接远程机器上的 dsh web，无需启动浏览器本地 Linux VM。',
      addHost: '添加主机',
      editHost: '编辑',
      deleteHost: '删除',
      connectHost: '连接',
      connectedBadge: '当前已连接',
      noHosts: '尚未保存任何远程主机。',
      tailnetPeersTitle: 'Tailnet 在线节点',
      tailnetPeersDesc: '从当前 Tailscale 网络快速添加 SSH 节点。',
      quickAdd: '添加',
      hostModalAdd: '添加远程主机',
      hostModalEdit: '编辑远程主机',
      saveHost: '保存主机',
      persistSecret: '记住凭据到浏览器 IndexedDB（默认仅保存在 Worker 内存中）',
    }
  : {
      reset: 'Browser data', resetDesc: 'Workspaces, sessions, settings and keys are stored in this browser', resetBtn: 'Clear',
      usage: (size: string) => `${size} used`, notPersisted: 'may be evicted when storage runs low',
      import: 'Upload workspace', importDesc: 'Unpack a ZIP archive into a new workspace. You can also right-click any folder in the Files panel to upload files.', importBtn: 'Upload',
      imported: (name: string) => `Created workspace ${name}`,
      export: 'Export workspace', exportDesc: 'Download a workspace as a ZIP archive. You can also right-click any folder in the Files panel.', exportBtn: 'Export', noWorkspaces: 'No workspaces to export',
      resetTitle: 'Clear browser data?', resetBody: 'This cannot be undone. Consider exporting the workspace first.', cancel: 'Cancel', confirmReset: 'Clear and reload',
      finishTitle: 'Finish DeepSeek sign-in', finishBody: 'Tap “Open DeepSeek sign-in” (or copy the link into Safari) and approve; when it lands on an unreachable 127.0.0.1:… page, copy the address bar URL and paste it below (with or without http://).',
      openSignIn: 'Open DeepSeek sign-in', copySignIn: 'Copy sign-in link', copiedSignIn: 'Copied', pasteCallback: 'Paste', preparingSignIn: 'Preparing sign-in link…',
      finish: 'Finish sign-in', close: 'Close', working: 'Working…',
      menuUpload: 'Upload files here', menuDownload: 'Download as ZIP', menuUploaded: (n: number) => `Uploaded ${String(n)} file(s)`, menuOutside: 'Only folders in workspaces or browser storage are supported',
      jspiTitle: 'Browser does not support the Linux sandbox',
      jspiBody: 'Workspace tools and the terminal require WebAssembly JSPI. Upgrade to Chrome / Edge 137+, Firefox 153+, or Safari / iOS 27+ for full functionality.',
      gotIt: 'Got it',
      networkGroup: 'Network',
      backendTitle: 'Public egress',
      backendWisp: 'Wisp',
      backendTailscale: 'Tailscale',
      backendEasytier: 'EasyTier',
      backendWispDesc: 'Browser and sandbox internet traffic is forwarded through a Wisp proxy; no private network is required.',
      backendTailscaleDesc: 'Public traffic is forwarded through a Tailscale Exit Node; tailnet addresses always go over Tailscale.',
      backendEasytierDesc: 'The EasyTier network backend is not implemented yet.',
      backendEasytierTitle: 'Not available yet',
      wispTitle: 'Wisp proxy server',
      wispDesc: 'Requests the browser cannot reach directly and sandbox traffic are forwarded through this proxy.',
      wispDefault: 'Default', wispLocal: 'Local', wispCustom: 'Custom',
      wispLocalHint: `Run ${WISP_LOCAL_COMMAND} on this machine; it is reached at ${WISP_LOCAL_URL}.`,
      wispSave: 'Save',
      wispSaved: 'Saved Wisp proxy URL',
      wispLocalDone: 'Switched to the local Wisp proxy',
      wispResetDone: 'Restored built-in Wisp proxy',
      tsTitle: 'Tailscale network',
      tsDesc: 'Join your Tailscale tailnet for private peer access, Exit Node egress, and remote SSH backends.',
      tsConnect: 'Connect Tailscale',
      tsSignIn: 'Sign in',
      tsLogout: 'Log out',
      tsAuthKeyPlaceholder: 'Optional: auth key (tskey-auth-…)',
      tsControlPlaceholder: 'Optional: custom control URL (default official)',
      tsOpenLogin: 'Open Tailscale login',
      tsExitTitle: 'Exit node',
      tsExitDesc: 'When the public egress is Tailscale, browser and sandbox internet traffic is forwarded through the selected Exit Node.',
      tsExitNone: 'None (direct + tailnet peers only)',
      tsExitRequired: 'Pick an Exit Node, or public traffic stays on Wisp',
      tsLocked: 'Tailscale is active in another browser tab. Close the other tab to connect here.',
      sandboxGroup: 'Linux sandbox',
      sandboxTitle: 'Enable Linux sandbox',
      sandboxDescOff: 'Chat and workspace files keep working; Bash, Python, ffmpeg, and the terminal need the sandbox.',
      sandboxDescIdle: 'Starts on first use, about 20–40 seconds.',
      sandboxDescRunning: (ms: number) => `Running, started in ${String(Math.round(ms / 100) / 10)} s.`,
      sandboxUnsupported: (problems: string) => `This browser cannot run the sandbox: ${problems}`,
      remoteGroup: 'Remote hosts',
      activeHostTitle: 'Active backend',
      activeLocal: 'Local browser sandbox (OPFS + Linux VM)',
      switchToLocal: 'Switch to Local',
      restartManaged: 'Restart managed DSH',
      savedHostsTitle: 'Saved remote hosts',
      savedHostsDesc: 'Connect to a remote machine running dsh web over Tailscale SSH — skips the local browser VM.',
      addHost: 'Add host',
      editHost: 'Edit',
      deleteHost: 'Delete',
      connectHost: 'Connect',
      connectedBadge: 'Active',
      noHosts: 'No remote hosts saved yet.',
      tailnetPeersTitle: 'Tailnet peers',
      tailnetPeersDesc: 'Quick-add a peer from your connected Tailscale network.',
      quickAdd: 'Add',
      hostModalAdd: 'Add remote host',
      hostModalEdit: 'Edit remote host',
      saveHost: 'Save host',
      persistSecret: 'Remember credentials in browser storage (default: Worker RAM only)',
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

// ── General → Data rows ─────────────────────────────────────────────────────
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
            const workspace = await uploadWorkspace(zip)
            window.dispatchEvent(new Event(STORAGE_CHANGED))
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

function BrowserDataRow() {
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
    <Row heading={T.reset} description={detail} message={message}>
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
  return <><ImportRow /><ExportRow /><BrowserDataRow /></>
}

// ── General → Network group (public backend + Tailscale) ────────────────────
function BackendRow({ prefs, onSaved }: { prefs: HostPreferencesStatus | null; onSaved: (next: HostPreferencesStatus) => void }) {
  const { message, busy, run } = useAction()
  const backend = prefs?.networkBackend ?? 'wisp'
  const description = backend === 'tailscale'
    ? T.backendTailscaleDesc
    : backend === 'easytier'
      ? T.backendEasytierDesc
      : T.backendWispDesc

  return (
    <Row heading={T.backendTitle} description={description} message={message}>
      <SegmentedControl id="dsh-browser-backend" label={T.backendTitle} value={backend}
        disabled={busy || prefs === null || !api()?.setPreferences}
        options={[
          { value: 'wisp', label: T.backendWisp },
          { value: 'tailscale', label: T.backendTailscale },
          { value: 'easytier', label: T.backendEasytier, disabled: true, title: T.backendEasytierTitle },
        ]}
        onChange={(next) => {
          if (next === 'easytier') return
          run(async () => { onSaved(await api()!.setPreferences({ networkBackend: next })) })
        }} />
    </Row>
  )
}

type WispMode = 'default' | 'local' | 'custom'
const wispMode = (url: string | null): WispMode => url === null ? 'default' : url === WISP_LOCAL_URL ? 'local' : 'custom'

function WispProxyRow({ prefs, onSaved }: { prefs: HostPreferencesStatus | null; onSaved: (next: HostPreferencesStatus) => void }) {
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

  return (
    <Row heading={T.wispTitle} description={T.wispDesc} message={message}>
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

function TailscaleNetworkRows({ backend }: { backend: NetworkBackendKind }) {
  const [status, setStatus] = useState<TailscaleStatus | null>(null)
  const [authKey, setAuthKey] = useState('')
  const [controlURL, setControlURL] = useState('')
  const { message, busy, run } = useAction()

  useEffect(() => {
    const ts = api()?.tailscale
    if (!ts) return
    void ts.getStatus().then((s) => {
      setStatus(s)
      if (s.config.controlURL) setControlURL(s.config.controlURL)
    }, () => {})
    return ts.onEvent((evt) => {
      if (evt.event === 'status' && evt.status) setStatus(evt.status)
    })
  }, [])

  const ts = api()?.tailscale
  const isRunning = status?.ipnState === 'Running'
  const isLocked = status?.phase === 'locked-by-other-tab'
  const exitNodes = (status?.netMap?.peers ?? []).filter(p => p.exitNodeOption)
  const selectedExit = status?.config.exitNodeId ?? ''
  const needsExitNode = backend === 'tailscale' && isRunning && exitNodes.length > 0 && selectedExit === ''

  const baseSummary = isLocked
    ? T.tsLocked
    : status?.netMap?.self.addresses.length
      ? `${status.netMap.self.name || 'tailscale'} · ${status.netMap.self.addresses[0]} (${status.ipnState})`
      : status?.phase === 'loading-wasm'
        ? 'Loading Tailscale WASM…'
        : status?.error
          ? `${T.tsDesc} · ${status.error}`
          : status && status.ipnState !== 'NoState'
            ? `${T.tsDesc} · ${status.ipnState}`
            : T.tsDesc
  const summary = needsExitNode ? `${baseSummary} · ${T.tsExitRequired}` : baseSummary

  return (
    <>
      <Row heading={T.tsTitle} description={summary} message={message} last={!isRunning || backend !== 'tailscale'}>
        {isRunning ? (
          <Button variant="outline" disabled={busy || !ts} onClick={() => {
            run(async () => { await ts!.logout() })
          }}>{busy ? T.working : T.tsLogout}</Button>
        ) : (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            {status?.ipnState === 'NeedsLogin' ? (
              <Button variant="primary" disabled={busy || !ts} onClick={() => {
                run(async () => { await ts!.login() })
              }}>{T.tsSignIn}</Button>
            ) : (
              <Button variant="primary" disabled={busy || !ts || isLocked} onClick={() => {
                run(async () => {
                  const next = await ts!.start({
                    ...(authKey.trim() ? { authKey: authKey.trim() } : {}),
                    ...(controlURL.trim() ? { controlURL: controlURL.trim() } : {}),
                  })
                  setStatus(next)
                  if (!authKey.trim() && next.ipnState === 'NeedsLogin') {
                    await ts!.login()
                  }
                })
              }}>{busy ? T.working : T.tsConnect}</Button>
            )}
          </div>
        )}
        {!isRunning ? (
          <div style={{ flex: '1 1 100%', display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 460 }}>
            <Input type="password" autoCapitalize="off" autoCorrect="off" spellCheck={false}
              value={authKey} placeholder={T.tsAuthKeyPlaceholder}
              onChange={(e) => { setAuthKey(e.currentTarget.value) }} />
            <Input type="url" inputMode="url" autoCapitalize="off" autoCorrect="off" spellCheck={false}
              value={controlURL} placeholder={T.tsControlPlaceholder}
              onChange={(e) => { setControlURL(e.currentTarget.value) }} />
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
      {isRunning && backend === 'tailscale' ? (
        <Row heading={T.tsExitTitle} description={T.tsExitDesc} last>
          <select
            aria-label={T.tsExitTitle}
            value={selectedExit}
            disabled={busy || !ts}
            onChange={(e) => {
              const id = e.currentTarget.value
              run(async () => {
                const next = await ts!.setPrefs({ exitNodeId: id, routeAll: id !== '' })
                setStatus(next)
              })
            }}
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'inherit', fontSize: 13 }}
          >
            <option value="">{T.tsExitNone}</option>
            {exitNodes.map(peer => (
              <option key={peer.id} value={peer.id}>
                {peer.name || peer.hostName} ({peer.addresses[0] ?? peer.id})
              </option>
            ))}
          </select>
        </Row>
      ) : null}
    </>
  )
}

function NetworkGroup() {
  // Remote Mode has no local dsh-host, so it has no public egress of its own.
  const canConfigure = Boolean(api()?.getPreferences)
  const [prefs, setPrefs] = useState<HostPreferencesStatus | null>(null)
  useEffect(() => {
    if (canConfigure) void api()!.getPreferences().then(setPrefs, () => {})
  }, [canConfigure])

  const backend = prefs?.networkBackend ?? 'wisp'
  return (
    <>
      {canConfigure ? <BackendRow prefs={prefs} onSaved={setPrefs} /> : null}
      {canConfigure && backend === 'wisp' ? <WispProxyRow prefs={prefs} onSaved={setPrefs} /> : null}
      <TailscaleNetworkRows backend={backend} />
    </>
  )
}

// ── General → Sandbox group (optional local Linux VM) ──────────────────────
function SandboxGroup() {
  const canConfigure = Boolean(api()?.getPreferences)
  const [prefs, setPrefs] = useState<HostPreferencesStatus | null>(null)
  const [vm, setVm] = useState<VmStatus | null>(null)
  const { message, busy, run } = useAction()

  const refreshVm = (): void => { void api()?.vmStatus().then(setVm, () => {}) }
  useEffect(() => {
    if (!canConfigure) return
    void api()!.getPreferences().then(setPrefs, () => {})
    refreshVm()
  }, [canConfigure])

  const enabled = prefs?.sandbox ?? true
  const description = !enabled
    ? T.sandboxDescOff
    : vm !== null && !vm.support.ok
      ? T.sandboxUnsupported(vm.support.problems.join(' · '))
      : vm?.running === true
        ? T.sandboxDescRunning(vm.bootMs ?? 0)
        : T.sandboxDescIdle

  return (
    <Row heading={T.sandboxTitle} description={description} message={message} last>
      <Switch
        checked={enabled}
        disabled={busy || prefs === null}
        label={T.sandboxTitle}
        onChange={(next) => {
          run(async () => {
            setPrefs(await api()!.setPreferences({ sandbox: next }))
            refreshVm()
          })
        }}
      />
    </Row>
  )
}

// ── General → Remote Hosts group (Tailscale SSH backends) ───────────────────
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
  wispUrl: string
  host: string
  port: string
  username: string
  authMethod: RemoteAuthMethod
  mode: RemoteDshMode
  launchCommand: string
  remotePort: string
  workingDirectory: string
  password: string
  privateKeyPem: string
  passphrase: string
  attachToken: string
  persistSecret: boolean
}

function emptyDraft(prefill?: Partial<HostFormDraft>): HostFormDraft {
  const transport: RemoteTransportKind = prefill?.transport ?? 'wisp'
  const defaultAuth: RemoteAuthMethod = transport === 'tailscale' ? 'tailscale' : 'privateKey'
  return {
    id: prefill?.id ?? `host-${Date.now().toString(36)}`,
    label: prefill?.label ?? '',
    transport,
    wispUrl: prefill?.wispUrl ?? '',
    host: prefill?.host ?? '',
    port: prefill?.port ?? '22',
    username: prefill?.username ?? 'root',
    authMethod: prefill?.authMethod ?? defaultAuth,
    mode: prefill?.mode ?? 'managed',
    launchCommand: prefill?.launchCommand ?? 'dsh web',
    remotePort: prefill?.remotePort ?? '3080',
    workingDirectory: prefill?.workingDirectory ?? '',
    password: '',
    privateKeyPem: '',
    passphrase: '',
    attachToken: '',
    persistSecret: false,
  }
}

function RemoteHostsGroup() {
  const [hosts, setHosts] = useState<RemoteHostConfig[]>([])
  const [tsStatus, setTsStatus] = useState<TailscaleStatus | null>(null)
  const [linkStatus, setLinkStatus] = useState<RemoteLinkStatus | null>(() => api()?.remoteHosts?.getLinkStatus() ?? null)
  const [draft, setDraft] = useState<HostFormDraft | null>(null)
  const [editingExisting, setEditingExisting] = useState(false)
  const { message, busy, run } = useAction()

  const browser = api()
  const isRemote = browser?.hostMode === 'remote'
  const activeHostId = browser?.activeHost?.kind === 'remote' ? browser.activeHost.hostId : null

  const reloadHosts = (): void => {
    void browser?.remoteHosts?.list().then(setHosts, () => {})
  }

  useEffect(() => {
    reloadHosts()
    const unsubLink = browser?.remoteHosts?.onLinkStatus?.(setLinkStatus)
    const ts = browser?.tailscale
    let unsubTs: (() => void) | undefined
    if (ts) {
      void ts.getStatus().then(setTsStatus, () => {})
      unsubTs = ts.onEvent((evt) => {
        if (evt.event === 'status' && evt.status) setTsStatus(evt.status)
      })
    }
    return () => {
      unsubLink?.()
      unsubTs?.()
    }
  }, [])

  const openEdit = (h: RemoteHostConfig): void => {
    setEditingExisting(true)
    setDraft(emptyDraft({
      id: h.id,
      label: h.label,
      transport: h.transport,
      wispUrl: h.wispUrl ?? '',
      host: h.host,
      port: String(h.port),
      username: h.username,
      authMethod: h.authMethod,
      mode: h.mode,
      launchCommand: h.launchCommand ?? 'dsh web',
      remotePort: h.remotePort ? String(h.remotePort) : '3080',
      workingDirectory: h.workingDirectory ?? '',
    }))
  }

  const saveDraft = (): void => {
    if (!draft || !browser?.remoteHosts) return
    const hostVal = draft.host.trim()
    const userVal = draft.username.trim()
    const portNum = Number.parseInt(draft.port, 10) || 22
    const remotePortNum = Number.parseInt(draft.remotePort, 10) || 3080
    if (!hostVal || !userVal) return

    run(async () => {
      const existing = hosts.find(h => h.id === draft.id)
      const authMethod: RemoteAuthMethod = draft.transport === 'wisp' && draft.authMethod === 'tailscale'
        ? 'privateKey'
        : draft.authMethod
      const cfg: RemoteHostConfig = {
        id: draft.id,
        label: draft.label.trim() || hostVal,
        transport: draft.transport,
        ...(draft.transport === 'wisp' && draft.wispUrl.trim() ? { wispUrl: draft.wispUrl.trim() } : {}),
        host: hostVal,
        port: portNum,
        username: userVal,
        authMethod,
        mode: draft.mode,
        ...(draft.mode === 'managed' ? { launchCommand: draft.launchCommand.trim() || 'dsh web' } : { remotePort: remotePortNum }),
        ...(draft.workingDirectory.trim() ? { workingDirectory: draft.workingDirectory.trim() } : {}),
        ...(existing?.hostKeyType ? { hostKeyType: existing.hostKeyType } : {}),
        ...(existing?.hostKeyFingerprint ? { hostKeyFingerprint: existing.hostKeyFingerprint } : {}),
      }
      await browser.remoteHosts!.save(cfg)

      const hasSecretInput = Boolean(draft.password || draft.privateKeyPem || draft.attachToken)
      if (hasSecretInput) {
        await browser.remoteHosts!.setSecret(
          cfg.id,
          {
            ...(draft.password ? { password: draft.password } : {}),
            ...(draft.privateKeyPem ? { privateKeyPem: draft.privateKeyPem } : {}),
            ...(draft.passphrase ? { passphrase: draft.passphrase } : {}),
            ...(draft.attachToken ? { attachToken: draft.attachToken } : {}),
          },
          draft.persistSecret,
        )
      }
      setDraft(null)
      reloadHosts()
    })
  }

  const peers = tsStatus?.netMap?.peers ?? []
  const activeDesc = isRemote
    ? [
        linkStatus?.hostLabel || activeHostId || 'Remote',
        linkStatus?.detail ?? '',
        linkStatus?.hostKeyFingerprint ? `SSH ${linkStatus.hostKeyType ?? ''} ${linkStatus.hostKeyFingerprint}` : '',
      ].filter(Boolean).join(' · ')
    : T.activeLocal

  return (
    <>
      <Row heading={T.activeHostTitle} description={activeDesc} message={message}>
        {isRemote ? (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button variant="outline" disabled={busy} onClick={() => {
              run(async () => { await browser?.remoteHosts?.restartManaged() })
            }}>{T.restartManaged}</Button>
            <Button variant="primary" onClick={() => { browser?.switchHost?.({ kind: 'local' }) }}>
              {T.switchToLocal}
            </Button>
          </div>
        ) : null}
      </Row>

      <Row heading={T.savedHostsTitle} description={T.savedHostsDesc} last={peers.length === 0}>
        <Button variant="outline" onClick={() => { setEditingExisting(false); setDraft(emptyDraft()) }}>
          {T.addHost}
        </Button>
        <div style={{ flex: '1 1 100%', display: 'flex', flexDirection: 'column', gap: 8 }}>
          {hosts.length === 0 ? (
            <div style={desc}>{T.noHosts}</div>
          ) : hosts.map(h => {
            const isCurrent = activeHostId === h.id
            return (
              <div key={h.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)', flexWrap: 'wrap' }}>
                <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                  <div style={title}>
                    {h.label} {isCurrent ? `(${T.connectedBadge})` : ''}
                  </div>
                  <div style={desc}>
                    {h.transport === 'tailscale' ? 'Tailscale' : 'Wisp'} · {h.username}@{h.host}:{String(h.port)} · {h.authMethod} · {h.mode}
                    {h.hostKeyFingerprint ? ` · ${h.hostKeyFingerprint}` : ''}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  {!isCurrent ? (
                    <Button variant="primary" onClick={() => { browser?.switchHost?.({ kind: 'remote', hostId: h.id }) }}>
                      {T.connectHost}
                    </Button>
                  ) : null}
                  <Button variant="outline" onClick={() => { openEdit(h) }}>{T.editHost}</Button>
                  <Button variant="outline" disabled={busy || isCurrent} onClick={() => {
                    if (isCurrent) return
                    run(async () => {
                      await browser?.remoteHosts?.delete(h.id)
                      reloadHosts()
                    })
                  }}>{T.deleteHost}</Button>
                </div>
              </div>
            )
          })}
        </div>
      </Row>

      {peers.length > 0 ? (
        <Row heading={T.tailnetPeersTitle} description={T.tailnetPeersDesc} last>
          <div style={{ flex: '1 1 100%', display: 'flex', flexDirection: 'column', gap: 6 }}>
            {peers.map(p => (
              <div key={p.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 10px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)' }}>
                <div style={{ minWidth: 0 }}>
                  <div style={title}>{p.hostName || p.name} {p.tailscaleSSHEnabled ? '· Tailscale SSH' : ''}</div>
                  <div style={desc}>{p.name} · {p.addresses[0] ?? ''} {p.online === false ? '(offline)' : ''}</div>
                </div>
                <Button variant="outline" onClick={() => {
                  setEditingExisting(false)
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

      <Modal
        open={draft !== null}
        onClose={() => { setDraft(null) }}
        title={editingExisting ? T.hostModalEdit : T.hostModalAdd}
        closeLabel={T.close}
        footer={
          <>
            <Button variant="outline" onClick={() => { setDraft(null) }}>{T.cancel}</Button>
            <Button variant="primary" disabled={busy || !draft?.host.trim() || !draft?.username.trim()} onClick={saveDraft}>
              {busy ? T.working : T.saveHost}
            </Button>
          </>
        }
      >
        {draft ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <Input value={draft.label} placeholder="Label (e.g. Dev Server)" onChange={(e) => { setDraft({ ...draft, label: e.currentTarget.value }) }} />
            <select value={draft.transport} style={selectStyle}
              onChange={(e) => {
                const nextTransport = e.currentTarget.value as RemoteTransportKind
                const nextAuth: RemoteAuthMethod = nextTransport === 'wisp' && draft.authMethod === 'tailscale'
                  ? 'privateKey'
                  : draft.authMethod
                setDraft({ ...draft, transport: nextTransport, authMethod: nextAuth })
              }}>
              <option value="wisp">Wisp (any public SSH host, no Tailscale needed)</option>
              <option value="tailscale">Tailscale (tailnet peer)</option>
            </select>
            {draft.transport === 'wisp' ? (
              <Input value={draft.wispUrl} placeholder="Optional custom Wisp URL (defaults to built-in relay)" autoCapitalize="off" autoCorrect="off" spellCheck={false}
                onChange={(e) => { setDraft({ ...draft, wispUrl: e.currentTarget.value }) }} />
            ) : null}
            <div style={{ display: 'flex', gap: 8 }}>
              <Input value={draft.host} placeholder={draft.transport === 'tailscale' ? 'MagicDNS / 100.x.y.z' : 'Hostname or public IP'} autoCapitalize="off" autoCorrect="off" spellCheck={false}
                onChange={(e) => { setDraft({ ...draft, host: e.currentTarget.value }) }} style={{ flex: 1 }} />
              <Input value={draft.port} placeholder="22" inputMode="numeric"
                onChange={(e) => { setDraft({ ...draft, port: e.currentTarget.value }) }} style={{ width: 80 }} />
            </div>
            <Input value={draft.username} placeholder="SSH username" autoCapitalize="off" autoCorrect="off" spellCheck={false}
              onChange={(e) => { setDraft({ ...draft, username: e.currentTarget.value }) }} />
            <div style={{ display: 'flex', gap: 8 }}>
              <select value={draft.authMethod} style={{ ...selectStyle, flex: 1 }}
                onChange={(e) => { setDraft({ ...draft, authMethod: e.currentTarget.value as RemoteAuthMethod }) }}>
                {draft.transport === 'tailscale' ? (
                  <option value="tailscale">Tailscale SSH (no password/key)</option>
                ) : null}
                <option value="privateKey">OpenSSH Private Key</option>
                <option value="password">OpenSSH Password</option>
              </select>
              <select value={draft.mode} style={{ ...selectStyle, flex: 1 }}
                onChange={(e) => { setDraft({ ...draft, mode: e.currentTarget.value as RemoteDshMode }) }}>
                <option value="managed">Managed dsh web</option>
                <option value="attachOnly">Attach only</option>
              </select>
            </div>
            {draft.authMethod === 'password' ? (
              <Input type="password" value={draft.password} placeholder="SSH password"
                onChange={(e) => { setDraft({ ...draft, password: e.currentTarget.value }) }} />
            ) : null}
            {draft.authMethod === 'privateKey' ? (
              <>
                <textarea value={draft.privateKeyPem} placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" rows={4}
                  onChange={(e) => { setDraft({ ...draft, privateKeyPem: e.currentTarget.value }) }}
                  style={{ ...selectStyle, fontFamily: 'monospace', fontSize: 11, resize: 'vertical' }} />
                <Input type="password" value={draft.passphrase} placeholder="Optional key passphrase"
                  onChange={(e) => { setDraft({ ...draft, passphrase: e.currentTarget.value }) }} />
              </>
            ) : null}
            {draft.mode === 'managed' ? (
              <>
                <Input value={draft.launchCommand} placeholder="dsh web" autoCapitalize="off" autoCorrect="off" spellCheck={false}
                  onChange={(e) => { setDraft({ ...draft, launchCommand: e.currentTarget.value }) }} />
                <Input value={draft.workingDirectory} placeholder="Optional working directory (e.g. ~/projects)"
                  onChange={(e) => { setDraft({ ...draft, workingDirectory: e.currentTarget.value }) }} />
              </>
            ) : (
              <>
                <Input value={draft.remotePort} placeholder="Remote loopback port (e.g. 3080)" inputMode="numeric"
                  onChange={(e) => { setDraft({ ...draft, remotePort: e.currentTarget.value }) }} />
                <Input type="password" value={draft.attachToken} placeholder="Launch token from remote dsh web"
                  onChange={(e) => { setDraft({ ...draft, attachToken: e.currentTarget.value }) }} />
              </>
            )}
            {(draft.authMethod !== 'tailscale' || draft.mode === 'attachOnly') ? (
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' }}>
                <input type="checkbox" checked={draft.persistSecret}
                  onChange={(e) => { setDraft({ ...draft, persistSecret: e.currentTarget.checked }) }} />
                {T.persistSecret}
              </label>
            ) : null}
          </div>
        ) : null}
      </Modal>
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
              }}>{copied ? T.copiedSignIn : T.copySignIn}</Button>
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

// ── Files panel: right-click a folder → upload here / download as ZIP ───────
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

const inBrowserStorage = (dir: string): boolean => /^(?:\/workspaces|\/root|\/tmp)(?:\/|$)/.test(dir)

export const inject = ['slots']

function UnsupportedBrowserModal() {
  const [problems, setProblems] = useState<string[] | null>(null)
  useEffect(() => {
    if (api()?.hostMode === 'remote') return
    void api()?.vmStatus().then((vm) => {
      if (vm.sandboxEnabled && !vm.support.ok) setProblems(vm.support.problems)
    }, () => {})
  }, [])
  if (problems === null) return null
  return (
    <Modal
      open
      onClose={() => { setProblems(null) }}
      title={T.jspiTitle}
      closeLabel={T.close}
      description={T.jspiBody}
      footer={<Button variant="primary" onClick={() => { setProblems(null) }}>{T.gotIt}</Button>}
    >
      {problems.length > 0 ? <div style={note(true)}>{problems.join(' · ')}</div> : null}
    </Modal>
  )
}

export function apply(ctx: Context): void {
  const slots = (ctx as unknown as { slots: {
    inject(name: string, register: () => (() => void) | Generator<() => void>): void
    register(options: Record<string, unknown>, component: (props: never) => ReactNode): () => void
  } }).slots

  slots.inject('settings.general.group', function* () {
    yield slots.register({
      name: 'settings.general.group', id: 'remote-hosts', order: 42,
      label: () => T.remoteGroup,
    }, RemoteHostsGroup)
    yield slots.register({
      name: 'settings.general.group', id: 'network', order: 45,
      label: () => T.networkGroup,
    }, NetworkGroup)
  })

  const browser = api()
  if (browser?.hostMode === 'remote') return

  slots.inject('settings.general.group', () => slots.register({
    name: 'settings.general.group', id: 'sandbox', order: 44,
    label: () => T.sandboxGroup,
  }, SandboxGroup))

  slots.inject('settings.general.group.data.item', () => slots.register({
    name: 'settings.general.group.data.item', id: 'dsh-browser-storage', order: 5,
  }, DataRows))
  slots.inject('shell.overlay', function* () {
    yield slots.register({ name: 'shell.overlay', id: 'dsh-browser-finish-sign-in' }, FinishSignInModal)
    yield slots.register({ name: 'shell.overlay', id: 'dsh-browser-unsupported-vm' }, UnsupportedBrowserModal)
  })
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

  if (browser === undefined) return
  const effect = (ctx as unknown as { effect(fn: () => () => void, label: string): void }).effect.bind(ctx)
  const stop = browser.onEvent((event) => {
    // Only a rewritten (non-loopback page) callback needs the paste step.
    if (event.event === 'account-sign-in-started' && event.rewritten) {
      pending.set({ callbackOrigin: event.callbackOrigin })
    }
  })
  effect(() => stop, 'dsh-browser: sign-in events')

  const onAccountChange = (ctx as unknown as {
    on(event: string, listener: (snapshot: { view?: { attempt?: { phase?: string; authorizeUrl?: string } } }) => void): () => void
  }).on('account-ui/change', (snapshot) => {
    const attempt = snapshot?.view?.attempt
    if (attempt?.authorizeUrl) pending.setAuthorizeUrl(attempt.authorizeUrl)
    else if (attempt && ['succeeded', 'failed', 'expired', 'cancelled'].includes(attempt.phase ?? '')) pending.set(null)
  })
  effect(() => onAccountChange, 'dsh-browser: sign-in authorize url')
}
