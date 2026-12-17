/**
 * Generic single-worker, idle-terminating RPC pool for heavy WASM sub-Workers (`ffmpeg`, `office`, etc.).
 *
 * - Holds 0 B of WASM linear memory and makes 0 network requests until `.run()` is called.
 * - Serializes calls on a single warm Worker across rapid back-to-back invocations (`defaultIdleMs`),
 *   then calls `worker.terminate()` so linear memory and preloaded buffers drop back to 0 B.
 * - Immediately calls `worker.terminate()` when a caller's `AbortSignal` aborts mid-call.
 */

import { IOS_APP } from '../../shared/protocol.ts'
import { reportAsset } from './assets.ts'
import type { ComponentEvent, DownloadReporter } from './fetch-progress.ts'

// A failed worker script has no job response. Keep it distinct from a rejected job.
export class WorkerCrashError extends Error {}

export interface WorkerWireRequest<Req> {
  readonly id: number
  readonly req: Req
}

export type WorkerWireResponse<Res> =
  | { readonly id: number; readonly ok: true; readonly res: Res }
  | { readonly id: number; readonly ok: false; readonly code?: string; readonly error: string }
  | { readonly id: number; readonly progress: string }
  | { readonly id: number; readonly download: ComponentEvent }

interface PlatformWorkerHandle<Req> {
  post(msg: WorkerWireRequest<Req>, transfer: ArrayBuffer[]): void
  terminate(): Promise<void> | void
}

interface ActiveWorker<Req, Res> {
  readonly handle: PlatformWorkerHandle<Req>
  onMessage: ((msg: WorkerWireResponse<Res>) => void) | null
  onError: ((err: Error) => void) | null
}

export interface EphemeralWorkerPoolOptions<Req> {
  readonly name: string
  /** Browser Worker script path relative to `dsh-host` (`./ffmpeg-worker.js`). */
  readonly browserScriptRelUrl: string
  /** Node `worker_threads` entry URL for Vitest (`new URL('./worker.ts', import.meta.url)`). */
  readonly nodeEntryUrl: URL
  readonly defaultIdleMs?: number
  /** Clone/extract transferable `ArrayBuffer`s before `postMessage` so caller buffers stay intact. */
  readonly prepareRequest?: (req: Req) => { readonly req: Req; readonly transfer: ArrayBuffer[] }
  readonly mapError?: (code: string | undefined, message: string) => Error
}

export interface EphemeralRunOptions {
  readonly signal?: AbortSignal
  /** The caller gives up ownership of request byte buffers after submission. */
  readonly transferInput?: boolean
  readonly idleMs?: number
  readonly workerEntryUrl?: string
  readonly onProgress?: (message: string) => void
}

/** Transfer a whole owned buffer, copying only shared memory and partial views. */
export function transferableBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return new Uint8Array(bytes.buffer)
  }
  return new Uint8Array(bytes)
}

export interface EphemeralWorkerPool<Req, Res> {
  run(req: Req, opts?: EphemeralRunOptions): Promise<Res>
  terminate(): Promise<void>
  isAlive(): boolean
}

export function createEphemeralWorkerPool<Req, Res>(
  poolOpts: EphemeralWorkerPoolOptions<Req>,
): EphemeralWorkerPool<Req, Res> {
  // On iPhone, release idle Wasm memory as soon as the current queue drains.
  const defaultIdleMs = IOS_APP ? 0 : poolOpts.defaultIdleMs ?? 5_000
  let current: ActiveWorker<Req, Res> | null = null
  let spawning: Promise<ActiveWorker<Req, Res>> | null = null
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let queueTail: Promise<void> = Promise.resolve()
  let nextId = 1
  const downloads = new Set<string>()

  function clearDownloads(): void {
    for (const name of downloads) reportAsset({ event: 'vm-component', name, progress: null })
    downloads.clear()
  }

  function clearIdle(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  async function terminate(): Promise<void> {
    clearIdle()
    clearDownloads()
    const active = current
    current = null
    spawning = null
    if (active !== null) {
      active.onMessage = null
      active.onError = null
      await active.handle.terminate()
    }
  }

  function scheduleIdle(idleMs: number): void {
    clearIdle()
    idleTimer = setTimeout(() => {
      idleTimer = null
      void terminate()
    }, idleMs)
  }

  async function spawnWorker(workerEntryUrl?: string): Promise<ActiveWorker<Req, Res>> {
    const isBrowserWorker = typeof WorkerGlobalScope !== 'undefined'
      && self instanceof WorkerGlobalScope
      && typeof Worker === 'function'

    if (isBrowserWorker) {
      const url = workerEntryUrl ?? new URL(`${poolOpts.browserScriptRelUrl}${self.location.search}`, self.location.href).href
      const w = new Worker(url, { type: 'module', name: poolOpts.name })
      const state: ActiveWorker<Req, Res> = {
        handle: {
          post: (msg, transfer) => w.postMessage(msg, transfer),
          terminate: () => w.terminate(),
        },
        onMessage: null,
        onError: null,
      }
      w.addEventListener('message', (e: MessageEvent<WorkerWireResponse<Res>>) => {
        state.onMessage?.(e.data)
      })
      w.addEventListener('error', (e: ErrorEvent) => {
        const msg = e.message || `${poolOpts.name} worker crashed`
        if (state.onError) {
          e.preventDefault()
          state.onError(new WorkerCrashError(msg))
        }
      })
      return state
    }

    const { Worker: NodeWorker } = await import('node:worker_threads')
    const entry = workerEntryUrl ? new URL(workerEntryUrl) : poolOpts.nodeEntryUrl
    const w = new NodeWorker(entry)
    const state: ActiveWorker<Req, Res> = {
      handle: {
        post: (msg, transfer) => w.postMessage(msg, transfer as never),
        terminate: async () => { await w.terminate() },
      },
      onMessage: null,
      onError: null,
    }
    w.on('message', (msg: WorkerWireResponse<Res>) => {
      state.onMessage?.(msg)
    })
    w.on('error', (err: Error) => {
      state.onError?.(err)
    })
    w.on('exit', (code: number) => {
      if (current === state) current = null
      if (code !== 0) {
        const msg = `${poolOpts.name} worker exited with code ${String(code)}`
        state.onError?.(poolOpts.mapError ? poolOpts.mapError('failed', msg) : new Error(msg))
      }
    })
    return state
  }

  async function acquire(workerEntryUrl?: string): Promise<ActiveWorker<Req, Res>> {
    clearIdle()
    if (current !== null) return current
    if (spawning !== null) return await spawning
    spawning = spawnWorker(workerEntryUrl).then((w) => {
      current = w
      return w
    }).finally(() => {
      spawning = null
    })
    return await spawning
  }

  return {
    isAlive: () => current !== null,
    terminate,
    async run(req: Req, opts: EphemeralRunOptions = {}): Promise<Res> {
      opts.signal?.throwIfAborted()
      const idleMs = opts.idleMs ?? defaultIdleMs

      const prev = queueTail
      let release!: () => void
      queueTail = new Promise<void>(r => { release = r })

      await prev
      try {
        opts.signal?.throwIfAborted()
        const worker = await acquire(opts.workerEntryUrl)
        const id = nextId++

        return await new Promise<Res>((resolve, reject) => {
          let settled = false
          const finish = (fn: () => void) => {
            if (settled) return
            settled = true
            opts.signal?.removeEventListener('abort', onAbort)
            if (current === worker) {
              clearDownloads()
              worker.onMessage = null
              worker.onError = null
            }
            fn()
          }

          const onAbort = () => {
            void terminate()
            finish(() => reject(opts.signal?.reason ?? new DOMException('Aborted', 'AbortError')))
          }
          opts.signal?.addEventListener('abort', onAbort, { once: true })

          worker.onMessage = (msg) => {
            if (msg.id !== id) return
            if ('progress' in msg) {
              opts.onProgress?.(msg.progress)
              return
            }
            if ('download' in msg) {
              const { name, progress } = msg.download
              if (progress) downloads.add(name)
              else downloads.delete(name)
              reportAsset(msg.download)
              return
            }
            scheduleIdle(idleMs)
            if (msg.ok) {
              finish(() => resolve(msg.res))
            } else {
              const err = poolOpts.mapError ? poolOpts.mapError(msg.code, msg.error) : new Error(msg.error)
              finish(() => reject(err))
            }
          }
          worker.onError = (err) => {
            void terminate()
            finish(() => reject(err))
          }

          const prepared = opts.transferInput && poolOpts.prepareRequest
            ? poolOpts.prepareRequest(req)
            : { req, transfer: [] }
          worker.handle.post({ id, req: prepared.req }, prepared.transfer)
        })
      } finally {
        release()
      }
    },
  }
}

/** Shared sub-Worker entry binder for both Web `WorkerGlobalScope` and Node `worker_threads`. */
export function bindWorkerEntry<Req, Res>(
  handler: (
    req: Req,
    reporter: DownloadReporter,
  ) => Promise<{ readonly res: Res; readonly transfer?: ArrayBuffer[] }>,
  errorCodeOf?: (err: unknown) => string | undefined,
): void {
  interface PortLike {
    postMessage(msg: WorkerWireResponse<Res>, transfer?: Transferable[]): void
  }

  async function dispatch(port: PortLike, msg: WorkerWireRequest<Req>): Promise<void> {
    if (typeof msg?.id !== 'number') return
    try {
      const { res, transfer } = await handler(msg.req, {
        log: progress => port.postMessage({ id: msg.id, progress }),
        report: download => port.postMessage({ id: msg.id, download }),
      })
      port.postMessage({ id: msg.id, ok: true, res }, transfer)
    } catch (err) {
      const code = errorCodeOf?.(err)
      port.postMessage({
        id: msg.id,
        ok: false,
        ...(code !== undefined ? { code } : {}),
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const isBrowserWorker = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope
  if (!isBrowserWorker) {
    void import('node:worker_threads').then(({ parentPort }) => {
      if (!parentPort) return
      parentPort.on('message', (msg: WorkerWireRequest<Req>) => {
        void dispatch(
          { postMessage: (m, t) => parentPort.postMessage(m, t as never) },
          msg,
        )
      })
    })
  } else {
    const scope = self as unknown as DedicatedWorkerGlobalScope
    scope.addEventListener('message', (event: MessageEvent<WorkerWireRequest<Req>>) => {
      void dispatch(scope, event.data)
    })
  }
}
