/** Page half of the dsh-browser control channel (see `src/shared/protocol.ts`). */
import { autoMemoryMiB } from '../../vendor/unkernel/js/web/memory.ts'
import type {
  BrowserHostConfig, ControlEvent, ControlHandshake, ControlResponse, HostPreferencesPatch, HostPreferencesStatus, StorageStatus, WorkspaceFile,
} from '../shared/protocol.ts'

export interface ControlClient {
  call<T = unknown>(op: string, payload?: unknown, transfer?: Transferable[]): Promise<T>
  onEvent(listener: (event: ControlEvent) => void): () => void
}

export function createControlClient(
  worker: Worker,
  config: BrowserHostConfig,
  tailscalePort?: MessagePort,
  easytierPort?: MessagePort,
): ControlClient {
  const channel = new MessageChannel()
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  const listeners = new Set<(event: ControlEvent) => void>()
  let nextId = 1

  channel.port1.addEventListener('message', (event: MessageEvent<ControlResponse | ControlEvent>) => {
    const data = event.data
    if ('event' in data) {
      for (const listener of listeners) listener(data)
      return
    }
    const entry = pending.get(data.id)
    if (entry === undefined) return
    pending.delete(data.id)
    if (data.ok) entry.resolve(data.result)
    else entry.reject(new Error(data.error))
  })
  channel.port1.start()
  // Run upstream's sizing on the page, where its coarse-pointer check is available.
  const handshake: ControlHandshake = {
    t: 'dsh-browser-ctrl',
    port: channel.port2,
    config,
    memoryMiB: autoMemoryMiB().mib,
    ...(tailscalePort ? { tailscalePort } : {}),
    ...(easytierPort ? { easytierPort } : {}),
  }
  const transfer: Transferable[] = [channel.port2]
  if (tailscalePort) transfer.push(tailscalePort)
  if (easytierPort) transfer.push(easytierPort)
  worker.postMessage(handshake, transfer)

  return {
    call<T>(op: string, payload?: unknown, xfer?: Transferable[]): Promise<T> {
      const id = nextId++
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
        if (xfer && xfer.length > 0) channel.port1.postMessage({ id, op, payload }, xfer)
        else channel.port1.postMessage({ id, op, payload })
      })
    },
    onEvent(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** Typed facade over the control channel, also exposed as `window.__DSH_BROWSER__`. */
export function createBrowserApi(ctrl: ControlClient) {
  return {
    flush: () => ctrl.call<{ flushed: boolean; backend: string }>('flush'),
    storageStatus: () => ctrl.call<StorageStatus>('storageStatus'),
    resetStorage: () => ctrl.call<{ reset: boolean; backend: string }>('resetStorage'),
    writeFile: (path: string, bytes: Uint8Array, mode?: number) => ctrl.call<{ path: string; size: number }>('writeFile', { path, bytes, mode }),
    readFile: (path: string) => ctrl.call<Uint8Array | null>('readFile', { path }),
    /** Files under `dir` (default `/workspaces/default`), paths relative to it. */
    exportDirectory: (dir?: string) => ctrl.call<{ files: WorkspaceFile[] }>('exportDirectory', { dir }),
    /** Write files under `dir` (default `/workspaces/default`). */
    importFiles: (files: WorkspaceFile[], dir?: string) => ctrl.call<{ imported: number; skipped: number }>('importFiles', { files, dir }),
    setTailscalePort: (port: MessagePort) => ctrl.call<{ attached: boolean }>('setTailscalePort', { port }, [port]),
    setEasyTierPort: (port: MessagePort) => ctrl.call<{ attached: boolean }>('setEasyTierPort', { port }, [port]),
    getPreferences: () => ctrl.call<HostPreferencesStatus>('getPreferences'),
    setPreferences: (patch: HostPreferencesPatch) => ctrl.call<HostPreferencesStatus>('setPreferences', patch),
    vmDownloadSize: () => ctrl.call<number>('vmDownloadSize'),
    prepareVmAssets: () => ctrl.call<void>('prepareVmAssets'),
    vmStatus: () => ctrl.call<{
      support: { ok: boolean; jspi: boolean; problems: string[] }
      opfs: boolean
      running: boolean
      backend: 'opfs' | null
      bootMs: number | null
    }>('vmStatus'),
    vmExec: (
      file: string,
      args: string[] = [],
      opts: { cwd?: string; env?: Record<string, string>; syncAfter?: boolean } = {},
    ) => ctrl.call<{ exitCode: number | null; signal: number | null; stdout: string; stderr: string }>('vmExec', {
      file,
      args,
      ...opts,
    }),
    vmStop: () => ctrl.call<{ stopped: boolean }>('vmStop'),
    vmRuntimeProbe: () => ctrl.call<Record<string, unknown>>('vmRuntimeProbe'),
  }
}

export type BrowserApi = ReturnType<typeof createBrowserApi>
