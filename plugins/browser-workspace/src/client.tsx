/**
 * Client face of `@dsh-browser/browser-workspace`: dsh-browser's browser-only features rendered
 * through the upstream UI's own slots and primitives, so they look and behave like the rest of
 * Settings instead of floating over the app.
 *
 * - General → Data: browser storage status, import files/ZIP into the workspace, export it as ZIP,
 *   clear this browser's data.
 * - Overlay: when a sign-in redirect lands on a loopback address nothing listens on (GitHub Pages,
 *   Home Screen app), a native modal asks for that address and finishes the sign-in.
 *
 * Talks to the page API the dsh-browser bootstrap installs as `window.__DSH_BROWSER__`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { Button, IconDownloadOutlineRegular, IconUploadOutlineRegular, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'

interface StorageStatus { backend: 'opfs'; usage: { files: number; directories: number; bytes: number } | null; persisted: boolean | null }
interface VmStatus { support: { ok: boolean; problems: string[] }; running: boolean; backend: 'opfs' | null; bootMs: number | null }
interface NetworkConfigStatus { customWispUrl: string | null; effectiveWispUrl: string; defaultWispUrl: string }
interface SignInEvent { event: 'account-sign-in-started'; callbackOrigin: string; rewritten: boolean }
interface BrowserApi {
  storageStatus(): Promise<StorageStatus>
  vmStatus(): Promise<VmStatus>
  getNetworkConfig(): Promise<NetworkConfigStatus>
  setNetworkConfig(wispUrl: string | null): Promise<NetworkConfigStatus>
  resetStorage(): Promise<unknown>
  exportWorkspaceZip(dir?: string): Promise<{ blob: Blob; files: number }>
  importIntoWorkspace(files: readonly File[], dir?: string): Promise<{ imported: number; skipped: number }>
  deliverCallback(href: string): Promise<void>
  onEvent(listener: (event: SignInEvent) => void): () => void
}

const api = (): BrowserApi | undefined => (globalThis as { __DSH_BROWSER__?: BrowserApi }).__DSH_BROWSER__

const zh = /^zh\b/i.test(document.documentElement.lang || navigator.language)
const T = zh
  ? {
      storage: '浏览器存储', storageOpfs: '工作区、会话与设置保存在此浏览器的私有存储（OPFS）中，刷新或离线后仍在。',
      usage: (files: number, size: string) => `${String(files)} 个文件 · ${size}`, persisted: '已申请持久化', notPersisted: '浏览器可能在空间不足时清理',
      import: '导入到工作区', importDesc: '把文件或 ZIP 压缩包放入默认工作区（/workspaces/default）。也可在文件面板中右键任意文件夹上传。', importBtn: '选择',
      imported: (n: number) => `已导入 ${String(n)} 个文件`,
      export: '导出工作区', exportDesc: '把默认工作区下载为 ZIP。也可在文件面板中右键任意文件夹下载。', exportBtn: '下载',
      reset: '清空浏览器数据', resetDesc: '删除此浏览器中保存的工作区文件、会话、设置与密钥，然后重新加载。', resetBtn: '清空…',
      resetTitle: '清空浏览器数据？', resetBody: '此操作无法撤销。建议先导出工作区。', cancel: '取消', confirmReset: '清空并重新加载',
      finishTitle: '完成 DeepSeek 登录', finishBody: '点击下方“打开 DeepSeek 登录页”（或复制链接到 Safari 打开）并完成授权；跳转到一个无法打开的 127.0.0.1:… 页面后，复制地址栏链接粘贴到下面（有无 http:// 均可）。',
      openSignIn: '打开 DeepSeek 登录页', copySignIn: '复制登录链接', copiedSignIn: '已复制', pasteCallback: '粘贴', preparingSignIn: '正在准备登录链接…',
      finish: '完成登录', close: '关闭', working: '处理中…',
      menuUpload: '上传文件到此处', menuDownload: '下载为 ZIP', menuUploaded: (n: number) => `已上传 ${String(n)} 个文件`, menuOutside: '只能对工作区或浏览器存储中的文件夹操作',
      vmRunning: 'Linux 沙箱运行中', vmStandby: 'Linux 沙箱待机', vmUnsupported: '浏览器不支持 Linux 沙箱（需 WebAssembly JSPI）',
      jspiTitle: '当前浏览器不支持内置 Linux 沙箱',
      jspiBody: '工作区文件系统与终端依赖 WebAssembly JSPI。请升级到 Chrome / Edge 137+、Firefox 153+ 或 Safari / iOS 27+ 以使用完整功能。',
      gotIt: '知道了',
      networkGroup: '网络',
      wispTitle: 'Wisp 代理服务器',
      wispDesc: '浏览器无法直连的请求及沙箱网络会通过此代理转发（留空使用默认节点）。也可本机运行 npx -p @mercuryworkshop/wisp-js wisp-js-server 后填 ws://127.0.0.1:5001/。',
      wispSave: '保存',
      wispReset: '恢复默认',
      wispSaved: '已保存 Wisp 代理地址',
      wispResetDone: '已恢复默认 Wisp 代理节点',
    }
  : {
      storage: 'Browser storage', storageOpfs: 'Workspace files, sessions and settings live in this browser’s private storage (OPFS) and survive reloads and going offline.',
      usage: (files: number, size: string) => `${String(files)} files · ${size}`, persisted: 'persistence granted', notPersisted: 'may be evicted under storage pressure',
      import: 'Import into workspace', importDesc: 'Copy files or a ZIP archive into the default workspace (/workspaces/default). You can also right-click any folder in the Files panel.', importBtn: 'Choose',
      imported: (n: number) => `Imported ${String(n)} file(s)`,
      export: 'Export workspace', exportDesc: 'Download the default workspace as a ZIP archive. You can also right-click any folder in the Files panel.', exportBtn: 'Download',
      reset: 'Clear browser data', resetDesc: 'Delete the workspace files, sessions, settings and keys saved in this browser, then reload.', resetBtn: 'Clear…',
      resetTitle: 'Clear browser data?', resetBody: 'This cannot be undone. Consider exporting the workspace first.', cancel: 'Cancel', confirmReset: 'Clear and reload',
      finishTitle: 'Finish DeepSeek sign-in', finishBody: 'Tap “Open DeepSeek sign-in” (or copy the link into Safari) and approve; when it lands on an unreachable 127.0.0.1:… page, copy the address bar URL and paste it below (with or without http://).',
      openSignIn: 'Open DeepSeek sign-in', copySignIn: 'Copy sign-in link', copiedSignIn: 'Copied', pasteCallback: 'Paste', preparingSignIn: 'Preparing sign-in link…',
      finish: 'Finish sign-in', close: 'Close', working: 'Working…',
      menuUpload: 'Upload files here', menuDownload: 'Download as ZIP', menuUploaded: (n: number) => `Uploaded ${String(n)} file(s)`, menuOutside: 'Only folders in workspaces or browser storage are supported',
      vmRunning: 'Linux VM running', vmStandby: 'Linux VM standby', vmUnsupported: 'Linux VM unsupported (WebAssembly JSPI required)',
      jspiTitle: 'Browser does not support the Linux sandbox',
      jspiBody: 'Workspace tools and the terminal require WebAssembly JSPI. Upgrade to Chrome / Edge 137+, Firefox 153+, or Safari / iOS 27+ for full functionality.',
      gotIt: 'Got it',
      networkGroup: 'Network',
      wispTitle: 'Wisp proxy server',
      wispDesc: 'Requests the browser cannot reach directly and sandbox traffic are forwarded through this proxy (leave blank for default). To run locally: npx -p @mercuryworkshop/wisp-js wisp-js-server, then use ws://127.0.0.1:5001/.',
      wispSave: 'Save',
      wispReset: 'Reset',
      wispSaved: 'Saved Wisp proxy URL',
      wispResetDone: 'Restored built-in Wisp proxy',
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

function StorageRow() {
  const [status, setStatus] = useState<StorageStatus | null>(null)
  const [vm, setVm] = useState<VmStatus | null>(null)
  useEffect(() => {
    const refresh = (): void => {
      void api()?.storageStatus().then(setStatus, () => {})
      void api()?.vmStatus().then(setVm, () => {})
    }
    refresh()
    window.addEventListener(STORAGE_CHANGED, refresh)
    return () => { window.removeEventListener(STORAGE_CHANGED, refresh) }
  }, [])
  const vmText = vm === null ? '' : !vm.support.ok ? T.vmUnsupported : vm.running ? T.vmRunning : T.vmStandby
  const detail = status === null ? '…'
    : [T.storageOpfs,
        vmText,
        status.usage ? T.usage(status.usage.files, formatBytes(status.usage.bytes)) : '',
        status.persisted !== null ? (status.persisted ? T.persisted : T.notPersisted) : '',
      ].filter(Boolean).join(' · ')
  return <Row heading={`${T.storage} · OPFS`} description={detail} />
}

function ImportRow() {
  const input = useRef<HTMLInputElement>(null)
  const { message, busy, run } = useAction()
  return (
    <Row heading={T.import} description={T.importDesc} message={message}>
      <input ref={input} type="file" multiple hidden onChange={(event) => {
        const files = Array.from(event.currentTarget.files ?? [])
        event.currentTarget.value = ''
        if (files.length > 0) {
          run(async () => {
            const { imported } = await api()!.importIntoWorkspace(files)
            window.dispatchEvent(new Event(STORAGE_CHANGED))
            return T.imported(imported)
          })
        }
      }} />
      <Button variant="outline" disabled={busy} onClick={() => input.current?.click()}>{busy ? T.working : T.importBtn}</Button>
    </Row>
  )
}

function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.click()
  setTimeout(() => { URL.revokeObjectURL(url) }, 10_000)
}

/** Ask for files with a transient input (menus have no persistent DOM to host one). */
function pickFiles(): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.addEventListener('change', () => { resolve(Array.from(input.files ?? [])) }, { once: true })
    input.addEventListener('cancel', () => { resolve([]) }, { once: true })
    input.click()
  })
}

function ExportRow() {
  const { message, busy, run } = useAction()
  return (
    <Row heading={T.export} description={T.exportDesc} message={message}>
      <Button variant="outline" disabled={busy} onClick={() => {
        run(async () => {
          const { blob } = await api()!.exportWorkspaceZip()
          downloadBlob(blob, 'dsh-workspace.zip')
        })
      }}>{busy ? T.working : T.exportBtn}</Button>
    </Row>
  )
}

function ResetRow() {
  const [open, setOpen] = useState(false)
  const { message, busy, run } = useAction()
  return (
    <Row heading={T.reset} description={T.resetDesc} message={message}>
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
  return <><StorageRow /><ImportRow /><ExportRow /><ResetRow /></>
}

// ── General → Network row (custom Wisp proxy server) ────────────────────────
function WispProxyRow() {
  const [net, setNet] = useState<NetworkConfigStatus | null>(null)
  const [draft, setDraft] = useState('')
  const { message, busy, run } = useAction()

  useEffect(() => {
    void api()?.getNetworkConfig().then((status) => {
      setNet(status)
      setDraft(status.customWispUrl ?? '')
    }, () => {})
  }, [])

  const currentSaved = net?.customWispUrl ?? ''
  const dirty = net !== null && draft.trim() !== currentSaved

  const save = (nextValue: string | null, okText: string): void => {
    run(async () => {
      const updated = await api()!.setNetworkConfig(nextValue)
      setNet(updated)
      setDraft(updated.customWispUrl ?? '')
      return okText
    })
  }

  return (
    <Row heading={T.wispTitle} description={T.wispDesc} message={message} last>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: '1 1 320px', maxWidth: 460 }}>
        <Input
          type="url"
          inputMode="url"
          aria-label={T.wispTitle}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          value={draft}
          placeholder={net?.defaultWispUrl || 'wss://wisp.example.com/'}
          onChange={(e) => { setDraft(e.currentTarget.value) }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && dirty && !busy) {
              const trimmed = draft.trim()
              save(trimmed === '' ? null : trimmed, trimmed === '' ? T.wispResetDone : T.wispSaved)
            }
          }}
          style={{ flex: 1, minWidth: 180 }}
        />
        <Button
          variant="outline"
          disabled={busy || !dirty}
          onClick={() => {
            const trimmed = draft.trim()
            save(trimmed === '' ? null : trimmed, trimmed === '' ? T.wispResetDone : T.wispSaved)
          }}
        >
          {busy ? T.working : T.wispSave}
        </Button>
        {net?.customWispUrl ? (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => { save(null, T.wispResetDone) }}
          >
            {T.wispReset}
          </Button>
        ) : null}
      </div>
    </Row>
  )
}

function NetworkGroup() {
  return <WispProxyRow />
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

const inBrowserStorage = (dir: string): boolean => /^(?:\/workspaces|\/dsh\/home)(?:\/|$)/.test(dir)

export const inject = ['slots', 'contextMenus', 'sessions']

function UnsupportedBrowserModal() {
  const [problems, setProblems] = useState<string[] | null>(null)
  useEffect(() => {
    void api()?.vmStatus().then((vm) => {
      if (!vm.support.ok) setProblems(vm.support.problems)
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

  slots.inject('settings.general.group', () => slots.register({
    name: 'settings.general.group', id: 'network', order: 45,
    label: () => T.networkGroup,
  }, NetworkGroup))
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

  const { contextMenus, sessions } = ctx as unknown as { contextMenus: ContextMenus; sessions: Sessions }
  const effect = (ctx as unknown as { effect(fn: () => () => void, label: string): void }).effect.bind(ctx)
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

  const browser = api()
  if (browser === undefined) return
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
