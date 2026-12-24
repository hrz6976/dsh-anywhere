import type { LocalMount } from '../worker/mounts.ts'
import type { ControlClient } from './control.ts'

const access = { mode: 'readwrite' } as const
type Directory = FileSystemDirectoryHandle & {
  queryPermission(options: typeof access): Promise<PermissionState>
  requestPermission(options: typeof access): Promise<PermissionState>
}

// Persist just the registry. Never copy the selected files into browser storage.
async function registry(save?: LocalMount[]): Promise<LocalMount[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('dsh-local-mounts', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('folders')
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })
  try {
    return await new Promise<LocalMount[]>((resolve, reject) => {
      const tx = db.transaction('folders', save ? 'readwrite' : 'readonly')
      const store = tx.objectStore('folders')
      const req = save ? store.put(save, 'mounts') : store.get('mounts')
      tx.oncomplete = () => resolve(save ?? req.result ?? [])
      tx.onabort = () => reject(tx.error)
    })
  } finally { db.close() }
}

function aliasFor(name: string, mounts: LocalMount[]) {
  const clean = name.normalize('NFC').replace(/[^\p{L}\p{N}_.-]+/gu, '-').replace(/^[.-]+/, '')
  const base = [...clean].slice(0, 60).join('').replace(/-+$/, '') || 'folder'
  let alias = base
  for (let n = 2; mounts.some(m => m.alias === alias); n++) alias = base + '-' + n
  return alias
}

interface State {
  folders: LocalMount[]
  pending: string[]
  prompt?: string
  error?: string
  busy: boolean
}

export function createLocalMounts(ctrl: ControlClient) {
  const supported = 'showDirectoryPicker' in window
  const listeners = new Set<() => void>()
  let state: State = { folders: [], pending: [], busy: false }
  let active = false
  let generation = 0
  let cooldown = 0
  const update = (change: Partial<State>) => {
    state = { ...state, ...change }
    for (const listener of listeners) listener()
  }
  const sync = (folders: LocalMount[]) => ctrl.call<void>('setLocalMounts', folders)
  const run = async (operation: (current: () => boolean) => Promise<void>) => {
    if (!active || state.busy) return
    const token = generation
    const current = () => token === generation
    update({ busy: true, error: undefined })
    try { await operation(current) }
    catch (e) {
      if (current() && (e as Error).name !== 'AbortError') update({ error: String(e) })
    } finally { if (current()) update({ busy: false }) }
  }
  const save = async (folders: LocalMount[], current: () => boolean) => {
    if (!current()) return
    await registry(folders)
    if (!current()) return
    await sync(folders)
    if (current()) update({ folders, pending: state.pending.filter(id => folders.some(m => m.id === id)) })
  }
  ctrl.onEvent(event => {
    if (event.event !== 'local-mount-denied' || !active || !state.folders.some(m => m.id === event.id)) return
    const pending = [...new Set([...state.pending, event.id])]
    update({ pending, prompt: state.prompt ?? (Date.now() >= cooldown ? event.id : undefined) })
  })
  function stop() {
    generation++
    active = false
    update({ folders: [], busy: false, pending: [], prompt: undefined, error: undefined })
    return sync([])
  }
  return {
    supported,
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    start() {
      if (!supported) return () => {}
      active = true
      void run(async current => {
        const folders = await registry()
        const pending: string[] = []
        for (const { id, handle } of folders) {
          const permission = await (handle as Directory).queryPermission(access).catch(() => 'denied')
          if (permission !== 'granted') pending.push(id)
        }
        if (!current()) return
        update({ folders, pending })
        await sync(folders)
      })
      return stop
    },
    add: (onMount?: (path: string) => Promise<void>) => run(async current => {
      const handle = await (window as unknown as { showDirectoryPicker(o: typeof access): Promise<Directory> })
        .showDirectoryPicker(access)
      if (!current()) return
      let alias: string | undefined
      for (const folder of state.folders) {
        if (await handle.isSameEntry(folder.handle)) {
          alias = folder.alias
          break
        }
      }
      if (!alias) {
        alias = aliasFor(handle.name, state.folders)
        await save([...state.folders, { handle, alias, id: crypto.randomUUID() }], current)
      }
      if (current()) await onMount?.('/mnt/' + alias)
    }),
    remove: (folder: LocalMount, onUnmount: (path: string) => Promise<void>) => run(async current => {
      await save(state.folders.filter(m => m.id !== folder.id), current)
      if (current()) await onUnmount('/mnt/' + folder.alias)
    }),
    dismiss() {
      cooldown = Date.now() + 15_000
      update({ prompt: undefined })
    },
    restore: (m: LocalMount) => run(async current => {
      const permission = await (m.handle as Directory).requestPermission(access)
      if (current()) {
        cooldown = Date.now() + 15_000
        update({ prompt: undefined, pending: permission === 'granted' ? state.pending.filter(id => id !== m.id) : state.pending })
      }
    }),
    async reset() {
      if (active) await stop()
      if (typeof indexedDB !== 'undefined') await registry([])
    },
  }
}
