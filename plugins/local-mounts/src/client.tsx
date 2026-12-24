import type { Context } from '@deepseek-ai/cordis'
import type { IWorkspaces } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { Button, IconFolderCloseRegular, IconPlusOutlineRegular, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useSyncExternalStore } from 'react'
import type { createLocalMounts } from '../../../src/page/local-mounts.ts'
import { isSshWorkspace } from '../../../src/shared/ssh-workspace.ts'
import { zh } from '../../browser-workspace/src/settings-ui.tsx'

type Mounts = ReturnType<typeof createLocalMounts>
const title = zh ? '本地文件夹' : 'Local folders'
const add = zh ? '添加本地文件夹' : 'Add local folder'
const remove = zh ? '卸载' : 'Unmount'
const restore = zh ? '恢复访问' : 'Restore access'
const cancel = zh ? '取消' : 'Cancel'
const row = { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, fontSize: 13 } as const
const muted = { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12, lineHeight: '18px' }
const iconButton = { width: 28, padding: 0, flexShrink: 0, color: 'var(--dsw-alias-label-secondary)' }

function AddFolder({ api, onMount }: { api: Mounts; onMount?: (path: string) => Promise<void> }) {
  const { busy } = useSyncExternalStore(api.subscribe, api.getSnapshot)
  if (!api.supported) return null
  // Leave room for the panel's drag handle when multiple sections are movable.
  return <Button size="sm" title={add} aria-label={add} disabled={busy} onClick={() => api.add(onMount)}
    style={{ ...iconButton, visibility: 'visible', marginInlineEnd: 'calc(24px * var(--section-grip-opacity, 0))' }}>
    <IconPlusOutlineRegular size={16} />
  </Button>
}

function Folders({ api, workspaces }: { api: Mounts; workspaces: IWorkspaces }) {
  const { folders, busy, pending, error } = useSyncExternalStore(api.subscribe, api.getSnapshot)
  if (!api.supported) return <div style={muted}>{zh ? '当前浏览器不支持选择本地文件夹。' : 'This browser cannot open local folders.'}</div>
  // Ejecting a shared mount invalidates its alias in every workspace. Keep main directories intact.
  async function onUnmount(path: string) {
    for (const { environmentId, resources } of workspaces.environments.getSnapshot()) {
      const remaining = resources.filter((resource, index) => index === 0 || resource.path !== path)
      if (remaining.length !== resources.length) await workspaces.updateEnvironment(environmentId, remaining)
    }
  }
  return <div>
    {folders.map(folder => {
      const name = folder.handle.name
      const unmount = remove + ' ' + name
      return <div key={folder.id} data-session-panel-row="" style={row}>
        <IconFolderCloseRegular size={16} />
        <span title={name} style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', userSelect: 'text' }}>{name}</span>
        {pending.includes(folder.id) && <Button size="sm" disabled={busy} onClick={() => api.restore(folder)}>{restore}</Button>}
        <Button size="sm" style={iconButton} title={unmount} aria-label={unmount} disabled={busy} onClick={() => api.remove(folder, onUnmount)}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M2.5 9.5 8 3l5.5 6.5zM2.5 13h11" />
          </svg>
        </Button>
      </div>
    })}
    {error && <div role="alert" style={{ ...muted, overflowWrap: 'anywhere', color: 'var(--dsw-alias-state-error-primary)' }}>{error}</div>}
  </div>
}

function Restore({ api }: { api: Mounts }) {
  const { folders, busy, prompt } = useSyncExternalStore(api.subscribe, api.getSnapshot)
  const folder = folders.find(m => m.id === prompt)
  if (!folder) return null
  const name = folder.handle.name
  return <Modal open title={restore} closeLabel={cancel} onClose={api.dismiss}
    description={zh ? `无法访问“${name}”。恢复权限后，请重试刚才的操作。` : `Cannot access “${name}”. Restore permission, then retry the operation.`}
    footer={<>
      <Button variant="outline" onClick={api.dismiss}>{cancel}</Button>
      <Button variant="primary" disabled={busy} onClick={() => api.restore(folder)}>{restore}</Button>
    </>} />
}

export const inject = ['slots', 'workspaces']

export function apply(ctx: Context) {
  const api = (window as Window & { __DSH_BROWSER__?: { localMounts?: Mounts } }).__DSH_BROWSER__?.localMounts
  if (!api) return
  const { workspaces } = ctx
  ctx.effect(() => api.start(), 'local folders')
  ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
    name: 'conversation.session.panel.section', id: 'local-folders', order: 10, label: () => title,
  }, ({ sessionId, useSessions }) => {
    const path = useSessions(s => s.byId[sessionId]?.cwd)
    return isSshWorkspace(path) ? null : <Folders api={api} workspaces={workspaces} />
  }))
  ctx.slots.inject('conversation.session.panel.section.actions', () => ctx.slots.register({
    name: 'conversation.session.panel.section.actions', key: 'local-folders',
  }, ({ sessionId, useWorkspaces }) => {
    const workspace = useWorkspaces(s => s.items.find(w => w.sessionIds.includes(sessionId)))
    if (!workspace || isSshWorkspace(workspace.path)) return null
    return <AddFolder api={api} onMount={async path => {
      const environment = workspaces.environments.getSnapshot().find(e => e.environmentId === workspace.defaultEnvironmentId)
      if (!environment || environment.resources.some(r => r.path === path)) return
      await workspaces.updateEnvironment(environment.environmentId, [...environment.resources, { kind: 'dir', path }])
    }} />
  }))
  ctx.slots.inject('settings.general.group.data.item', () => ctx.slots.register({
    name: 'settings.general.group.data.item', id: 'local-folders', order: 100,
  }, () => <div style={{ paddingBlock: 16 }}>
    <div style={{ ...row, justifyContent: 'space-between', fontSize: 14 }}>{title}<AddFolder api={api} /></div>
    <Folders api={api} workspaces={workspaces} />
  </div>))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'local-folder-permission',
  }, () => <Restore api={api} />))
}
