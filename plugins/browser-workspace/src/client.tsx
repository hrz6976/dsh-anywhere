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
import type { RemoteTransportKind, RemoteAuthMethod, RemoteHostConfig, RemoteHostSecret } from '../../../src/remote/types.ts'
import { useNetworks, useMeshStatus } from './networks.tsx'
import { zh, row, rowText, title, desc, note, Row, errorText, useAction, plainInput, field, selectStyle, signInLinkStyle } from './settings-ui.tsx'
import { IOS_APP, type ComponentDownload, type ControlEvent } from '../../../src/shared/protocol.ts'
import { isSshWorkspace } from '../../../src/shared/ssh-workspace.ts'
import { ConnectInstance } from './instances.tsx'
import { feedback, hapticsEnabled, hasNative, setHaptics } from './native.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceGroup, readWorkspaceArchive } from '../../../src/page/workspace-zip.ts'
import type { AppUpdates } from '../../../src/page/app-updates.ts'
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { IWorkspaces, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { UseSessions } from '@deepseek-ai/dsh-client-ui-session/client'
import type { UseSessionStatus } from '@deepseek-ai/dsh-client-ui-session-status/client'
import { Button, IconCheckOutlineRegular, IconCopyOutlineRegular, Tooltip, useClipboardCopy, IconTerminalOutlineRegular, IconWindowOutlineRegular, IconDownloadOutlineRegular, IconRefreshOutlineRegular, IconGlobeOutlineMedium, IconInfoOutlineRegular, IconDatabaseOutlineMedium, IconTerminalOutlineMedium, IconUploadOutlineRegular, Input, Modal, SegmentedControl, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { createContext, useContext, useCallback, type ComponentType, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'

interface StorageStatus { backend: 'opfs'; usage: { files: number; directories: number; bytes: number } | null; persisted: boolean | null }
interface VmStatus {
  support: { ok: boolean; problems: string[] }
  running: boolean
  bootMs: number | null
}
type AssetEvent = Extract<ControlEvent, { event: 'vm-asset' }>
type NetworkBackendKind = 'wisp' | 'tailscale' | 'easytier'
interface HostPreferencesStatus {
  networkError: string | null
  networkBackend: NetworkBackendKind
  wispUrl: string | null
  effectiveWispUrl: string
  defaultWispUrl: string
}
type WorkspaceArchive = Awaited<ReturnType<typeof readWorkspaceArchive>>
interface BrowserApi {
  readWorkspaceArchive: typeof readWorkspaceArchive
  importWorkspaceFolder(archive: WorkspaceArchive): Promise<string>
  exportWorkspaces(groups: WorkspaceGroup[]): Promise<{ blob: Blob; files: number }>
  updates: AppUpdates
  getPreferences(): Promise<HostPreferencesStatus>
  setPreferences(patch: { networkBackend?: NetworkBackendKind; wispUrl?: string | null }): Promise<HostPreferencesStatus>
  storageStatus(): Promise<StorageStatus>
  vmStatus(): Promise<VmStatus>
  vmDownloadSize(): Promise<number>
  prepareVmAssets(): Promise<void>
  remoteHosts?: ReturnType<typeof import('../../../src/page/ssh.ts').sshWorkspaces> & {
    list(): Promise<RemoteHostConfig[]>
    save(host: RemoteHostConfig, secret?: RemoteHostSecret, persist?: boolean): Promise<RemoteHostConfig>
    delete(hostId: string): Promise<{ deleted: true }>
    credentialScope(hostId: string): Promise<'browser' | 'tab' | null>
  }
  resetStorage(): Promise<unknown>
  flush(): Promise<unknown>
  createBackup(password: string): Promise<Blob>
  restoreBackup(archive: Blob, password: string): Promise<void>
  exportWorkspaceZip(...dirs: string[]): Promise<{ blob: Blob; files: number }>
  importIntoWorkspace(files: readonly File[], dir?: string): Promise<{ imported: number; skipped: number }>
  deliverCallback(href: string): Promise<void>
  onEvent(listener: (event: ControlEvent) => void): () => void
}

const api = (): BrowserApi | undefined => (globalThis as { __DSH_BROWSER__?: BrowserApi }).__DSH_BROWSER__

const WISP_LOCAL_URL = 'ws://127.0.0.1:5001/'
const WISP_LOCAL_COMMAND = 'npx -p @mercuryworkshop/wisp-js wisp-js-server'

const T = zh
  ? {
      reset: '浏览器数据', resetDesc: '工作区、会话、设置与密钥都保存在此浏览器中', resetBtn: '清空',
      usage: (size: string) => `已用 ${size}`, notPersisted: '空间不足时可能被浏览器清理',
      import: '上传工作区', importDesc: '从 ZIP 创建一个或多个工作区，保留原有工作区。', importBtn: '上传',
      imported: (name: string) => `已创建工作区 ${name}`,
      export: '导出工作区', exportDesc: (name: string) => `将「${name}」或全部工作区的浏览器文件夹下载为 ZIP。不含挂载目录和会话。`, exportBtn: '导出', noWorkspace: '请先打开保存在浏览器中的工作区。',
      resetTitle: '清空浏览器数据？', resetBody: '此操作无法撤销。建议先备份 DSH 数据。', cancel: '取消', confirmReset: '清空并重新加载',
      finishTitle: '完成 DeepSeek 登录', finishBody: '点击下方“打开 DeepSeek 登录页”（或复制链接到 Safari 打开）并完成授权；跳转到一个无法打开的 127.0.0.1:… 页面后，复制地址栏链接粘贴到下面（有无 http:// 均可）。',
      openSignIn: '打开 DeepSeek 登录页', copySignIn: '复制登录链接', copied: '已复制', pasteCallback: '粘贴', preparingSignIn: '正在准备登录链接…',
      finish: '完成登录', close: '关闭', working: '处理中…',
      menuUpload: '上传文件到此处', menuDownload: '下载为 ZIP', menuUploaded: (n: number) => `已上传 ${String(n)} 个文件`, menuOutside: '只能对工作区或浏览器存储中的文件夹操作',
      network: '网络', hosts: '主机', data: '数据',
      dataGroup: '数据管理', storageGroup: '工作区与存储',
      egressGroup: '公网出口',
      egressDesc: '浏览器优先直连。出口不可用时不会自动切换。',
      egressSandbox: 'EasyTier 仅代理沙箱流量。',
      egressWisp: 'Wisp 代理',
      egressTailscale: 'Tailscale',
      egressEasytier: 'EasyTier',
      wispTitle: 'Wisp 代理服务器',
      wispDefault: '默认', wispLocal: '本地', wispCustom: '自定义',
      wispLocalHint: `在本机运行 ${WISP_LOCAL_COMMAND}，然后经 ${WISP_LOCAL_URL} 连接。`,
      wispSave: '保存',
      wispSaved: '已保存 Wisp 代理地址',
      wispLocalDone: '已切换到本地 Wisp 代理',
      wispResetDone: '已恢复默认 Wisp 代理节点',
      meshGroup: '组网',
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
      hostModalAdd: '添加远程主机',
      hostModalEdit: '编辑远程主机',
      saveHost: '保存主机',
      persistSecret: '在此浏览器中记住凭据',
    }
  : {
      reset: 'Browser data', resetDesc: 'Workspaces, sessions, settings and keys are stored in this browser', resetBtn: 'Clear',
      usage: (size: string) => `${size} used`, notPersisted: 'may be evicted when storage runs low',
      import: 'Upload workspace', importDesc: 'Create one or more workspaces from a ZIP. Existing workspaces are kept.', importBtn: 'Upload',
      imported: (name: string) => `Created workspace ${name}`,
      export: 'Export workspace', exportDesc: (name: string) => `Download browser folders in “${name}” or all workspaces as a ZIP. Excludes mounts and sessions.`, exportBtn: 'Export', noWorkspace: 'Open a browser workspace to export its files.',
      resetTitle: 'Clear browser data?', resetBody: 'This cannot be undone. Back up your DSH data first.', cancel: 'Cancel', confirmReset: 'Clear and reload',
      finishTitle: 'Finish DeepSeek sign-in', finishBody: 'Tap “Open DeepSeek sign-in” (or copy the link into Safari) and approve; when it lands on an unreachable 127.0.0.1:… page, copy the address bar URL and paste it below (with or without http://).',
      openSignIn: 'Open DeepSeek sign-in', copySignIn: 'Copy sign-in link', copied: 'Copied', pasteCallback: 'Paste', preparingSignIn: 'Preparing sign-in link…',
      finish: 'Finish sign-in', close: 'Close', working: 'Working…',
      menuUpload: 'Upload files here', menuDownload: 'Download as ZIP', menuUploaded: (n: number) => `Uploaded ${String(n)} file(s)`, menuOutside: 'Only folders in workspaces or browser storage are supported',
      network: 'Network', hosts: 'Hosts', data: 'Data',
      dataGroup: 'Data management', storageGroup: 'Workspaces and storage',
      egressGroup: 'Internet egress',
      egressDesc: 'The browser tries a direct connection first. Exits never switch automatically.',
      egressSandbox: 'EasyTier only proxies sandbox traffic.',
      egressWisp: 'Wisp proxy',
      egressTailscale: 'Tailscale',
      egressEasytier: 'EasyTier',
      wispTitle: 'Wisp proxy server',
      wispDefault: 'Default', wispLocal: 'Local', wispCustom: 'Custom',
      wispLocalHint: `Run ${WISP_LOCAL_COMMAND} on this machine; it is reached at ${WISP_LOCAL_URL}.`,
      wispSave: 'Save',
      wispSaved: 'Saved Wisp proxy URL',
      wispLocalDone: 'Switched to the local Wisp proxy',
      wispResetDone: 'Restored built-in Wisp proxy',
      meshGroup: 'Private networks',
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
      hostModalAdd: 'Add remote host',
      hostModalEdit: 'Edit remote host',
      saveHost: 'Save host',
      persistSecret: 'Remember credentials in this browser',
    }

const formatBytes = (n: number): string => n < 1024 ? `${String(n)} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`
// ── Settings → Data ─────────────────────────────────────────────────────
const STORAGE_CHANGED = 'dsh-browser:storage-changed'

/** Set in `apply`; rows only render after the plugin is applied. */
let workspaces: IWorkspaces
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

/** Each ZIP gets a new directory. Only the workspace controller registers its folders. */
async function importArchive(archive: WorkspaceArchive, groups?: WorkspaceGroup[]) {
  const { items: existing } = workspaceSnapshot()
  const taken = new Set(existing.map(w => w.title))
  const root = await api()!.importWorkspaceFolder(archive)
  const created: WorkspaceView[] = []
  const names: string[] = []
  // New registrations appear at the top of the sidebar.
  const items = groups ? [...groups].reverse() : [{ title: root.split('/').at(-1)!, folders: [''] }]
  try {
    for (const group of items) {
      const resources = group.folders.map(folder => ({ kind: 'dir' as const, path: folder ? root + '/' + folder : root }))
      // create() reuses a workspace by main path. Register at the fresh parent first
      // so workspaces that share a main folder still get distinct identities.
      const workspace = await workspaces.create({ path: root })
      if (existing.some(w => w.workspaceId === workspace.workspaceId) || created.some(w => w.workspaceId === workspace.workspaceId)) {
        throw new Error('Workspace path is already registered')
      }
      created.push(workspace)
      if (groups) await workspaces.updateEnvironment(workspace.defaultEnvironmentId, resources)
      let title = group.title
      for (let n = 2; taken.has(title); n++) title = group.title + '-' + n
      if (workspace.title !== title) await workspaces.rename(workspace.workspaceId, title)
      taken.add(title)
      names.unshift(title)
    }
  } catch (error) {
    await Promise.allSettled(created.map(w => workspaces.delete(w.workspaceId)))
    throw error
  }
  await api()!.flush()
  window.dispatchEvent(new Event(STORAGE_CHANGED))
  void feedback('success')
  return T.imported(names.join(zh ? '、' : ', '))
}

function ImportRow({ restore }: { restore(file: File): void }) {
  const { message, busy, run } = useAction()
  const [pending, setPending] = useState<WorkspaceArchive>()
  const choose = (groups?: WorkspaceGroup[]) => {
    if (!pending) return
    setPending(undefined)
    run(() => importArchive(pending, groups))
  }
  return (
    <Row heading={T.import} description={T.importDesc} message={message}>
      <Button variant="outline" disabled={busy} onClick={() => {
        run(async () => {
          const [zip] = await pickFiles({ accept: '.zip,application/zip' })
          if (!zip) return
          try {
            const archive = await api()!.readWorkspaceArchive(zip)
            if (archive.backup) return restore(zip)
            if (!archive.groups && archive.roots.length > 1) return setPending(archive)
            return await importArchive(archive, archive.groups)
          } catch (error) {
            void feedback('error')
            throw error
          }
        })
      }}>{busy ? T.working : T.importBtn}</Button>
      {pending && <Modal open onClose={() => setPending(undefined)} title={T.import} closeLabel={T.close}
        description={zh ? '此 ZIP 包含多个顶层文件夹。请选择导入方式。' : 'How should the top-level folders in this ZIP be imported?'}>
        <div style={{ display: 'grid', gap: 8 }}>
          <Button variant="primary" onClick={() => choose(pending.roots.map(title => ({ title, folders: [title] })))}>
            {zh ? '每个文件夹创建一个工作区' : 'One workspace per folder'}
          </Button>
          <Button variant="outline" onClick={() => choose([{ title: pending.name || 'workspace', folders: pending.roots }])}>
            {zh ? '将多个文件夹加入同一工作区' : 'One workspace with multiple folders'}
          </Button>
          <Button variant="outline" onClick={() => choose()}>{zh ? '保留为单个项目目录' : 'Keep as one project folder'}</Button>
        </div>
      </Modal>}
    </Row>
  )
}

function ExportRow({ useSessions }: { useSessions: UseSessions }) {
  const { message, busy, run } = useAction()
  const sessionId = useSessions(({ byId }) => {
    // Match the sidebar selection even when viewing a child session.
    let session = Object.values(byId).find(row => (row.retainedBy.mainView ?? 0) > 0)
    const seen = new Set<SessionId>()
    while (session?.origin === 'subagent' || session?.origin === 'side') {
      if (!session.parentId || seen.has(session.id)) return
      seen.add(session.id)
      session = byId[session.parentId]
    }
    return session?.id
  })
  const { items } = useSyncExternalStore(subscribeWorkspaces, workspaceSnapshot)
  const environments = useSyncExternalStore(workspaces.environments.subscribe, workspaces.environments.getSnapshot)
  const workspace = items.find(w => sessionId !== undefined && w.sessionIds.includes(sessionId))
  const foldersFor = (w: WorkspaceView) => environments.find(e => e.environmentId === w.defaultEnvironmentId)
    ?.resources.map(resource => resource.path).filter(dir =>
      inBrowserStorage(dir) && dir !== '/root' && !/^\/root\/\.dsh(?:\/|$)/.test(dir)) ?? []
  const dirs = workspace ? foldersFor(workspace) : []
  const all = items.map(w => ({ title: w.title, folders: foldersFor(w) })).filter(group => group.folders.length)
  const available = workspace && dirs.length > 0
  return (
    <Row heading={T.export} description={available ? T.exportDesc(workspace.title) : T.noWorkspace} message={message}>
      <Button variant="outline" disabled={busy || !available} onClick={() => {
        if (!available) return
        run(async () => {
          const { blob } = dirs.length === 1 ? await api()!.exportWorkspaceZip(dirs[0])
            : await api()!.exportWorkspaces([{ title: workspace.title, folders: dirs }])
          downloadBlob(blob, workspace.title + '.zip')
        })
      }}>{busy ? T.working : T.exportBtn}</Button>
      <Button variant="outline" disabled={busy || !all.length} onClick={() => {
        run(async () => { downloadBlob((await api()!.exportWorkspaces(all)).blob, 'workspaces.zip') })
      }}>{zh ? '导出全部' : 'Export all'}</Button>
    </Row>
  )
}

function BackupDialog({ backup, close }: { backup: File | 'create'; close(): void }) {
  const [password, setPassword] = useState('')
  const [repeat, setRepeat] = useState('')
  const { message, busy, run } = useAction()
  const create = backup === 'create'
  const passwordLabel = zh ? '备份密码' : 'Backup password'
  const mismatch = create && repeat.length > 0 && password !== repeat
  const submit = () => run(async () => {
    if (backup === 'create') {
      const blob = await api()!.createBackup(password)
      downloadBlob(blob, 'dsh-backup-' + new Date().toISOString().slice(0, 10) + '.zip')
      close()
    } else {
      await api()!.restoreBackup(backup, password)
      location.reload()
    }
  })
  const explanation = create
    ? zh ? '备份包含已保存的密钥和会话。请使用至少 12 个字符的独立密码并妥善保管。忘记密码将无法恢复。'
      : 'This backup includes saved keys and conversations. Choose a unique password of at least 12 characters. You’ll need it to restore the backup.'
    : zh ? '仅恢复自己创建的备份。此操作将替换此浏览器中的工作区、会话、设置、插件和 DSH 凭据，结束当前任务并重新加载。建议先备份当前数据。'
      : 'Only restore a backup you created. This replaces browser workspaces, sessions, settings, plugins and DSH credentials, interrupts active tasks and reloads the app. Back up your current data first.'
  return <Modal open title={create ? (zh ? '备份 DSH 数据' : 'Back up DSH data') : (zh ? '恢复 DSH 数据' : 'Restore DSH data')}
    tone={create ? undefined : 'warning'} description={explanation} closeLabel={T.close} onClose={() => { if (!busy) close() }}
    footer={<>
      <Button variant="outline" disabled={busy} onClick={close}>{T.cancel}</Button>
      <Button variant="primary" disabled={busy || !password || (create && (password.length < 12 || password !== repeat))} onClick={submit}>
        {busy ? T.working : create ? (zh ? '下载加密备份' : 'Download encrypted backup') : (zh ? '替换并重新加载' : 'Replace and reload')}
      </Button>
    </>}>
    <div style={{ display: 'grid', gap: 12 }}>
      {!create && <div style={{ ...desc, overflowWrap: 'anywhere' }}>{backup.name}</div>}
      <label style={field}>{passwordLabel}
        <Input data-modal-autofocus type="password" autoComplete={create ? 'new-password' : 'off'}
          value={password} onChange={e => setPassword(e.currentTarget.value)} disabled={busy} />
      </label>
      {create && <label style={field}>{zh ? '确认密码' : 'Confirm password'}
        <Input type="password" autoComplete="new-password" value={repeat} onChange={e => setRepeat(e.currentTarget.value)} disabled={busy} />
      </label>}
      {mismatch && <div style={note(true)}>{zh ? '两次密码不一致' : 'Passwords do not match'}</div>}
      {message && <div role="alert" style={note(true)}>{zh && message.text === 'Incorrect password or damaged backup'
        ? '密码错误或备份已损坏' : message.text}</div>}
    </div>
  </Modal>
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

// ── Network → Internet egress ──────────────────────────────────────────
type WispMode = 'default' | 'local' | 'custom'
const wispMode = (url: string | null): WispMode => url === null ? 'default' : url === WISP_LOCAL_URL ? 'local' : 'custom'

function EgressSelector({ prefs, onSaved }: { prefs: HostPreferencesStatus | null; onSaved: (next: HostPreferencesStatus) => void }) {
  const { message, busy, run } = useAction()
  const networks = useNetworks()
  const backend = prefs?.networkBackend ?? 'wisp'
  const disabled = backend !== 'wisp' && !networks[backend] ? networkNames[backend] : null
  const select = (networkBackend: NetworkBackendKind) => {
    run(async () => { onSaved(await api()!.setPreferences({ networkBackend })) })
  }
  if (!networks.tailscale && !networks.easytier && !disabled && !prefs?.networkError) return null
  return (
    <div style={{ display: 'grid', gap: 12, paddingTop: 16 }}>
      {(networks.tailscale || networks.easytier) && <SegmentedControl id="dsh-browser-egress" label={T.egressGroup} value={backend}
        disabled={busy || !prefs}
        options={[
          { value: 'wisp', label: T.egressWisp },
          ...(networks.tailscale ? [{ value: 'tailscale' as const, label: T.egressTailscale }] : []),
          ...(networks.easytier ? [{ value: 'easytier' as const, label: T.egressEasytier }] : []),
        ]}
        onChange={select} />}
      {disabled && <div style={{ ...row, border: 0, paddingTop: 0 }}>
        <span role="status" style={{ ...note(true), flex: 1 }}>{zh ? `${disabled} 插件已停用` : `${disabled} is disabled`}</span>
        {!networks.tailscale && !networks.easytier && <Button variant="outline" disabled={busy} onClick={() => select('wisp')}>
          {zh ? '改用 Wisp 代理' : 'Use Wisp'}
        </Button>}
      </div>}
      {(message || prefs?.networkError) && <div role="alert" style={note(true)}>{message?.text ?? prefs?.networkError}</div>}
    </div>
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

  return (
    <Row heading={T.wispTitle} description={null} message={message} last={last}>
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

const hostLine = (h: RemoteHostConfig) => h.username + '@' + h.host + ':' + h.port
const networkNames = { auto: zh ? '自动' : 'Automatic', tailscale: 'Tailscale', easytier: 'EasyTier' }
const authNames = { tailscale: 'Tailscale SSH', privateKey: zh ? '私钥' : 'Private key', password: zh ? '密码' : 'Password' }

function HostEditor({ initial, existing, close, saved }: {
  initial: HostFormDraft; existing?: RemoteHostConfig; close(): void; saved(): void
}) {
  const ssh = api()!.remoteHosts!
  const networks = useNetworks()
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
  const problem = transport !== 'auto' && !networks[transport]
    ? (zh ? `请先启用 ${networkNames[transport]} 插件，或更改连接网络。` : `Enable ${networkNames[transport]} or select another network.`)
    : /[\s/@?#]/.test(host) || (host.includes(':') && !host.includes('::') && host.split(':').length !== 8)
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
          {Object.entries(networkNames).map(([key, name]) => {
            const available = key === 'auto' || key in networks
            return (available || key === transport) && <option key={key} value={key} disabled={!available}>{name}</option>
          })}
        </select>
      </label>
      <label style={field}>{zh ? '认证方式' : 'Authentication'}
        <select value={authMethod} style={selectStyle} onChange={e => setDraft({ ...draft, authMethod: e.currentTarget.value as RemoteAuthMethod })}>
          {transport === 'tailscale' && (networks.tailscale || authMethod === 'tailscale') && <option disabled={!networks.tailscale} value="tailscale">Tailscale SSH</option>}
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

function RemoteHostsGroup() {
  const { tailscale } = useNetworks()
  const [tsStatus] = useMeshStatus(tailscale?.api)
  const Peers = tailscale?.Peers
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

      {Peers && peers.length > 0 && <Peers peers={peers} add={host => setDraft(emptyDraft(host))} />}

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
interface DirectoryTarget { sessionId: string; path: string; hostId?: string }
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

function Group({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) {
  const headingId = `dsh-anywhere-${id}`
  return (
    <section style={groupStyle} aria-labelledby={headingId}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <h3 id={headingId} style={groupTitle}>{label}</h3>
        {hint && <Tooltip label={hint} portal>
          <Button size="sm" style={{ padding: 3, height: 22, color: desc.color }} aria-label={hint}><IconInfoOutlineRegular size={15} /></Button>
        </Tooltip>}
      </div>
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

const downloads = createSnapshotStore<Record<string, ComponentDownload>>({})
const vmAssets = createSnapshotStore<Partial<Record<AssetEvent['asset'], AssetEvent>>>({})
const accent = 'var(--dsw-alias-brand-primary-new-colorprimary-new-color)'
const activityTitle: CSSProperties = { ...groupTitle, display: 'flex', alignItems: 'center', gap: 7 }

function useVmDownloads() {
  const assets = useSyncExternalStore(vmAssets.subscribe, vmAssets.getSnapshot)
  return Object.values(assets).filter(part => part.state !== 'cached')
}

function BrowserActivity({ useSessionStatus }: { useSessionStatus: UseSessionStatus }) {
  const parts = useVmDownloads()
  const components = useSyncExternalStore(downloads.subscribe, downloads.getSnapshot)
  if (parts.some(part => part.state === 'loading')) return <LinuxProgress parts={parts} />
  const entries = Object.entries(components)
  if (!entries.length) return <AppUpdate notice useSessionStatus={useSessionStatus} />
  return <div className="browser-notice linux-background">
    <div style={{ display: 'grid', gap: 12, maxHeight: '30vh', overflowY: 'auto' }}>
      {entries.map(([name, { loaded, total, installing }]) => {
        const action = installing ? (zh ? '正在安装' : 'Installing') : (zh ? '正在下载' : 'Downloading')
        return <div key={name}>
          <DownloadMeter label={action + ' ' + name} loaded={loaded} total={installing ? undefined : total} />
        </div>
      })}
    </div>
  </div>
}

function LinuxProgress({ parts, expected }: { parts: AssetEvent[]; expected?: number }) {
  const total = expected ?? parts.reduce((sum, part) => sum + part.total, 0)
  const loaded = Math.min(total, parts.reduce((sum, part) => sum + part.loaded, 0))
  return <div className={expected === undefined ? 'browser-notice linux-background' : 'linux-preparing'}>
    <DownloadMeter label={T.sandboxProgress} loaded={loaded} total={total} hideTitle={expected !== undefined} />
  </div>
}

function DownloadMeter({ label, loaded, total, hideTitle }: { label: string; loaded: number; total?: number; hideTitle?: boolean }) {
  const percent = total ? Math.min(100, Math.floor(100 * loaded / total)) : undefined
  const size = total ? `${(loaded / 1e6).toFixed(1)} / ${(total / 1e6).toFixed(1)} MB`
    : loaded < 1e6 ? `${Math.round(loaded / 1000)} KB` : `${(loaded / 1e6).toFixed(1)} MB`
  return <>
    {!hideTitle && <div style={{ ...activityTitle, marginBottom: 6 }}>
      <IconDownloadOutlineRegular size={16} aria-hidden="true" />{label}
    </div>}
    <div style={{ ...note(false), display: 'flex', justifyContent: 'space-between', fontVariantNumeric: 'tabular-nums', marginBottom: 7 }}>
      <span>{size}</span>{percent !== undefined && <span style={{ color: accent, fontWeight: 500 }}>{percent}%</span>}
    </div>
    <div role="progressbar" aria-label={label} aria-valuenow={percent} aria-valuetext={percent === undefined ? size : `${percent}%, ${size}`}
      style={{ height: 5, borderRadius: 8, overflow: 'hidden', background: 'var(--dsw-alias-border-l2)' }}>
      <div style={{ width: percent === undefined ? '35%' : percent + '%', height: '100%', borderRadius: 'inherit', background: accent }} />
    </div>
  </>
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
      @keyframes dsh-download { from { transform: translateX(-100%) } to { transform: translateX(290%) } }
      @media (prefers-reduced-motion: no-preference) {
        .linux-background [role="progressbar"]:not([aria-valuenow]) > div { animation: dsh-download 1.3s ease-in-out infinite }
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
  const { easytier, tailscale } = useNetworks()
  const [ts, setTs] = useMeshStatus(tailscale?.api)
  const [et, setEt] = useMeshStatus(easytier?.api)
  useEffect(() => {
    void api()?.getPreferences().then(setPrefs, () => {})
  }, [])

  return (
    <div style={pageStyle}>
      <h2 style={pageTitle}>{T.network}</h2>
      <Group id="egress" label={T.egressGroup} hint={IOS_APP ? undefined : easytier ? T.egressDesc + ' ' + T.egressSandbox : T.egressDesc}>
        {IOS_APP ? <Row last heading={zh ? '本机直连' : 'On this iPhone'}
          description={zh ? '公网请求由这台 iPhone 发出。沙箱、账号服务和公网 SSH 使用 App 内置的 Wisp，不会转到公共代理。'
            : 'Public connections originate on this iPhone. The sandbox, account services and public SSH use the built-in Wisp server.'} />
          : <>
            <EgressSelector prefs={prefs} onSaved={setPrefs} />
            {prefs && <div id={`dsh-browser-egress-${prefs.networkBackend}-panel`} role={tailscale || easytier ? 'tabpanel' : undefined}
              aria-labelledby={tailscale || easytier ? `dsh-browser-egress-${prefs.networkBackend}` : undefined}>
              {prefs.networkBackend === 'wisp' && <WispProxyRow prefs={prefs} onSaved={setPrefs} last />}
              {tailscale && prefs.networkBackend === 'tailscale' && <tailscale.ExitRow client={tailscale.api} status={ts} setStatus={setTs} />}
              {easytier && prefs.networkBackend === 'easytier' && <easytier.ExitRow client={easytier.api} status={et} setStatus={setEt} />}
            </div>}
          </>}
      </Group>
      {(tailscale || easytier) && <Group id="private-networks" label={T.meshGroup}>
        {tailscale && <tailscale.Row client={tailscale.api} status={ts} setStatus={setTs} last={!easytier} />}
        {easytier && <easytier.Row client={easytier.api} status={et} setStatus={setEt} isEgress={prefs?.networkBackend === 'easytier'} last />}
      </Group>}
    </div>
  )
}

function HostsSection() {
  return (
    <div style={pageStyle}>
      <h2 style={pageTitle}>{T.hosts}</h2>
      <Group id="dsh-instances" label={zh ? 'DSH 实例' : 'DSH instances'}>
        <Row last heading={zh ? '连接已有的 dsh web' : 'Connect to an existing dsh web server'}
          description={zh ? '在新标签页使用目标实例的模型、会话和工作区。' : 'Use its models, sessions and workspaces in a new tab.'}>
          <ConnectInstance placement="settings" />
        </Row>
      </Group>
      <Group id="remote-hosts" label={T.remoteGroup}><RemoteHostsGroup /></Group>
      <Group id="sandbox" label={T.sandboxGroup}><SandboxRow /></Group>
    </div>
  )
}

const dataItems = 'settings.general.group.data.item'

function DataSection({ renderSlot, useSessions }: {
  renderSlot(name: typeof dataItems, props: object): ReactNode
  useSessions: UseSessions
}) {
  const [backup, setBackup] = useState<File | 'create'>()
  return (
    <div style={pageStyle}>
      <h2 style={pageTitle}>{T.data}</h2>
      <Group id="data" label={T.dataGroup}>
        <style>{`[data-slot="${dataItems}"] > [data-slot-item] + [data-slot-item] > :first-child {
          border-top: 0.5px solid var(--dsw-alias-border-l2);
        }`}</style>
        {renderSlot(dataItems, {})}
      </Group>
      <Group id="storage" label={T.storageGroup}>
        <ImportRow restore={setBackup} />
        <ExportRow useSessions={useSessions} />
        <Row heading={zh ? 'DSH 数据备份' : 'DSH backup'}
          description={zh ? '加密保存浏览器工作区、会话、设置与 DSH 凭据。不含挂载的本地文件夹、SSH 主机或 Linux 系统。'
            : 'Encrypt browser workspaces, sessions, settings and DSH credentials. Excludes mounted folders, SSH hosts and the Linux system.'}>
          <Button variant="outline" onClick={() => setBackup('create')}>{zh ? '备份' : 'Back up'}</Button>
          <Button variant="outline" onClick={() => {
            void pickFiles({ accept: '.zip,application/zip' }).then(([file]) => setBackup(file))
          }}>{zh ? '恢复' : 'Restore'}</Button>
        </Row>
        {backup && <BackupDialog backup={backup} close={() => setBackup(undefined)} />}
        <BrowserDataRow last />
      </Group>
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

function HostDirectory({ Browser, manageHosts, ...props }: WorkspacePickerProps & { manageHosts?: () => void }) {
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
        else if (id === 'manage' && manageHosts) {
          props.onClose()
          manageHosts()
        }
        else if (id === '') setLocal({})
        else setHost(id)
      }}>
      <option value="">{localVm}</option>
      {host && !hosts.some(h => h.id === host) && <option value={host} disabled>{unavailableHost}</option>}
      {hosts.map(h => <option key={h.id} value={h.id}>{h.label}</option>)}
      <option value="add">＋ {T.addHost}</option>
      {manageHosts && <option value="manage">{zh ? '管理主机…' : 'Manage hosts…'}</option>}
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
    workspaces = (localCtx as unknown as { workspaces: IWorkspaces }).workspaces
    const effect = (localCtx as unknown as { effect(fn: () => () => void, label: string): void }).effect.bind(localCtx)
    effect(() => contextMenus.register({
      id: 'dsh-browser.directory-transfer', target: 'directory', order: 800,
      resolve: (target) => {
        if (target.hostId !== undefined) return []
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
  function WorkspaceDirectory(props: WorkspacePickerProps) {
    if (!props.open) return null
    const settings = ctx.get('settingsNavigation')
    return <HostDirectory {...props} manageHosts={settings && (() => settings.open({ section: 'hosts' }))} />
  }
  Object.assign(browser, { WorkspaceDirectory, WorkspaceHost, workspaceLabel, PrepareLocalVm })
  // On iPhone, keep instance management in the sidebar and Hosts settings.
  if (!IOS_APP) Object.assign(browser, { ConnectInstance })
  const effect = (ctx as unknown as { effect(fn: () => () => void, label: string): void }).effect.bind(ctx)
  const stop = browser.onEvent((event) => {
    if (event.event === 'vm-component') downloads.update(current => {
      if (event.progress) current[event.name] = event.progress
      else delete current[event.name]
    })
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
