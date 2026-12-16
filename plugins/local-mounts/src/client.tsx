import type { Context } from '@deepseek-ai/cordis'
import { Button, IconFolderCloseRegular, IconPlusOutlineRegular, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useState, useSyncExternalStore } from 'react'
import type { createLocalMounts } from '../../../src/page/local-mounts.ts'
import { isSshWorkspace } from '../../../src/shared/ssh-workspace.ts'
import { zh } from '../../browser-workspace/src/settings-ui.tsx'

type Mounts = ReturnType<typeof createLocalMounts>
const title = zh ? '本地文件夹' : 'Local folders'
const add = zh ? '添加本地文件夹' : 'Add local folder'
const readOnly = zh ? '只读' : 'Read only'
const remove = zh ? '卸载' : 'Unmount'
const restore = zh ? '恢复访问' : 'Restore access'
const cancel = zh ? '取消' : 'Cancel'
const row = { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, fontSize: 13 } as const
const muted = { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12, lineHeight: '18px' }

function Folders({ api }: { api: Mounts }) {
  const { folders, busy, pending, error } = useSyncExternalStore(api.subscribe, api.getSnapshot)
  const [ro, setRo] = useState(false)
  if (!api.supported) return <div style={muted}>{zh ? '当前浏览器不支持选择本地文件夹。' : 'This browser cannot open local folders.'}</div>
  return <div style={{ display: 'grid', gap: 8, minWidth: 0, gridTemplateColumns: 'minmax(0,1fr)' }}>
    <div style={muted}>{zh ? '所有本地工作区共享。写入会直接修改电脑上的文件。' : 'Shared across local workspaces. Writes change files on your computer.'}</div>
    {folders.map(folder => {
      const path = '/mnt/' + folder.alias
      return <div key={folder.id} style={row}>
        <IconFolderCloseRegular size={16} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div title={folder.handle.name} style={{ overflowWrap: 'anywhere', userSelect: 'text' }}>{path}</div>
          <div style={muted}>{folder.writable ? (zh ? '读写' : 'Read & write') : readOnly}</div>
          {pending.includes(folder.id) && <Button variant="outline" disabled={busy} onClick={() => api.restore(folder)}>{restore}</Button>}
        </div>
        <Button variant="outline" aria-label={remove + ' ' + path} disabled={busy} onClick={() => api.remove(folder.id)}>{remove}</Button>
      </div>
    })}
    <div style={{ ...row, flexWrap: 'wrap', justifyContent: 'space-between' }}>
      <Button variant="outline" disabled={busy} onClick={() => api.add(!ro)}><IconPlusOutlineRegular size={14} />{add}</Button>
      <label style={{ ...row, gap: 4 }}><input type="checkbox" checked={ro} disabled={busy} onChange={e => setRo(e.currentTarget.checked)} />{readOnly}</label>
    </div>
    {error && <div role="alert" style={{ ...muted, overflowWrap: 'anywhere', color: 'var(--dsw-alias-state-error-primary)' }}>{error}</div>}
  </div>
}

function Restore({ api }: { api: Mounts }) {
  const { folders, busy, prompt } = useSyncExternalStore(api.subscribe, api.getSnapshot)
  const folder = folders.find(m => m.id === prompt)
  if (!folder) return null
  const path = '/mnt/' + folder.alias
  return <Modal open title={restore} closeLabel={cancel} onClose={api.dismiss}
    description={zh ? `无法访问 ${path}。恢复权限后，请重试刚才的操作。` : `Cannot access ${path}. Restore permission, then retry the operation.`}
    footer={<>
      <Button variant="outline" onClick={api.dismiss}>{cancel}</Button>
      <Button variant="primary" disabled={busy} onClick={() => api.restore(folder)}>{restore}</Button>
    </>} />
}

export const inject = ['slots']

export function apply(ctx: Context) {
  const api = (window as Window & { __DSH_BROWSER__?: { localMounts?: Mounts } }).__DSH_BROWSER__?.localMounts
  if (!api) return
  ctx.effect(() => api.start(), 'local folders')
  ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
    name: 'conversation.session.panel.section', id: 'local-folders', order: 10, label: () => title,
  }, ({ sessionId, useSessions }) => {
    const path = useSessions(s => s.byId[sessionId]?.cwd)
    return isSshWorkspace(path) ? null : <Folders api={api} />
  }))
  ctx.slots.inject('settings.general.group.data.item', () => ctx.slots.register({
    name: 'settings.general.group.data.item', id: 'local-folders', order: 100,
  }, () => <div style={{ paddingBlock: 16 }}>
    <div style={{ marginBottom: 6, fontSize: 14 }}>{title}</div>
    <Folders api={api} />
  </div>))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'local-folder-permission',
  }, () => <Restore api={api} />))
}
