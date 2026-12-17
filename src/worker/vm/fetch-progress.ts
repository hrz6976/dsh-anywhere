/**
 * Minimal, throttled HTTP download progress reporting for on-demand R2 WASM assets.
 *
 * Emits concise newline-terminated status lines suitable for both interactive terminals and
 * non-TTY agent subprocess logs (`stderr`), without ANSI escape codes or carriage-return noise.
 */

import type { ComponentDownload, ControlEvent } from '../../shared/protocol.ts'

export type ComponentEvent = Extract<ControlEvent, { event: 'vm-component' }>
export interface DownloadReporter {
  log: (message: string) => void
  report?: (event: ComponentEvent) => void
}

export function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${String(bytes)} B`
}

export interface DownloadProgressOptions {
  /** Size of the entire download when known before fetching the first file. */
  readonly expectedBytes?: number
  /** Number of HTTP responses expected in this batch (defaults to 1). */
  readonly expectedResponses?: number
  /** Minimum interval in ms between incremental progress lines (defaults to 1500 ms). */
  readonly intervalMs?: number
}

export class DownloadProgressTracker {
  private readonly prefix: string
  private readonly label: string
  private readonly reporter?: DownloadReporter
  private expectedResponses: number
  private readonly expectedBytes?: number
  private readonly intervalMs: number
  private knownResponses = 0
  private loadedBytes = 0
  private totalBytes = 0
  private unknownTotal = false
  private lastReportAt = 0
  private lastSampleAt = -Infinity
  private lastReportedBytes = 0
  private started = false

  constructor(
    prefix: string,
    label: string,
    reporter?: DownloadReporter,
    opts: DownloadProgressOptions = {},
  ) {
    this.prefix = prefix
    this.label = label
    this.reporter = reporter
    this.expectedResponses = opts.expectedResponses ?? 1
    this.expectedBytes = opts.expectedBytes
    this.intervalMs = opts.intervalMs ?? 1_500
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.lastReportAt = performance.now()
    this.sample()
    this.reporter?.log(`${this.prefix} Fetching ${this.label}...`)
  }

  expectRemaining(count: number): void {
    this.expectedResponses = this.knownResponses + count
  }

  addTotal(bytes: number | null): void {
    this.knownResponses += 1
    if (bytes !== null && Number.isFinite(bytes) && bytes > 0) {
      this.totalBytes += bytes
    } else {
      this.unknownTotal = true
    }
  }

  addLoaded(bytes: number): void {
    if (bytes <= 0) return
    this.loadedBytes += bytes
    const now = performance.now()
    // Keep UI updates independent of terminal throttling and flush each completed file.
    const complete = this.loadedBytes === this.totalBytes || this.loadedBytes === this.expectedBytes
    if (this.reporter?.report && (complete || now - this.lastSampleAt >= 100)) {
      this.lastSampleAt = now
      this.sample()
    }
    if (!this.reporter) return
    if (now - this.lastReportAt < this.intervalMs || this.loadedBytes === this.lastReportedBytes) return
    this.lastReportAt = now
    this.lastReportedBytes = this.loadedBytes
    this.emitProgress()
  }

  private sample(progress: ComponentDownload | null = { loaded: this.loadedBytes, total: this.total }): void {
    this.reporter?.report?.({ event: 'vm-component', name: this.label, progress })
  }

  finish(): void {
    this.sample(null)
  }

  initializing(): void {
    if (!this.reporter || !this.started) return
    this.finish()
    const size = this.loadedBytes > 0 ? ` (${formatByteSize(this.loadedBytes)})` : ''
    this.reporter.log(`${this.prefix} Initializing ${this.label}${size}...`)
  }

  private get total(): number | undefined {
    if (this.expectedBytes) return this.expectedBytes
    return this.knownResponses >= this.expectedResponses && !this.unknownTotal && this.totalBytes > 0
      ? this.totalBytes : undefined
  }

  private emitProgress(): void {
    if (!this.reporter) return
    const total = this.total
    if (total !== undefined) {
      const pct = Math.min(100, Math.round((this.loadedBytes / total) * 100))
      this.reporter.log(
        `${this.prefix} Fetching ${this.label}: ${formatByteSize(this.loadedBytes)} / ${formatByteSize(total)} (${String(pct)}%)`,
      )
    } else {
      this.reporter.log(`${this.prefix} Fetching ${this.label}: ${formatByteSize(this.loadedBytes)}`)
    }
  }
}

export async function readResponseBytes(
  res: Response,
  tracker?: DownloadProgressTracker,
  expectedBytes?: number,
): Promise<Uint8Array> {
  const headerLen = res.headers.get('content-length')
  const contentLength = headerLen !== null && /^\d+$/.test(headerLen.trim())
    ? Number(headerLen.trim())
    : null
  tracker?.addTotal(expectedBytes ?? contentLength)

  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer())
    tracker?.addLoaded(bytes.byteLength)
    return bytes
  }

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.byteLength === 0) continue
      chunks.push(value)
      total += value.byteLength
      tracker?.addLoaded(value.byteLength)
    }
  } finally {
    reader.releaseLock()
  }

  if (chunks.length === 1) return chunks[0]!
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export function meteredBody(res: Response, tracker?: DownloadProgressTracker) {
  if (!res.body) throw new Error('Missing runtime response body')
  tracker?.addTotal(Number(res.headers.get('content-length')) || null)
  return res.body.pipeThrough(new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
    transform(chunk, controller) {
      tracker?.addLoaded(chunk.byteLength)
      controller.enqueue(chunk)
    },
  }))
}

export async function compileWasmResponse(res: Response, tracker?: DownloadProgressTracker, gzip = false): Promise<WebAssembly.Module> {
  const metered = meteredBody(res, tracker)
  const body = gzip ? metered.pipeThrough(new DecompressionStream('gzip')) : metered
  return WebAssembly.compileStreaming(new Response(body, { headers: { 'Content-Type': 'application/wasm' } }))
}
