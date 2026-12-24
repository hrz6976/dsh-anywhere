/**
 * `onnxruntime-web` (WebGPU + Wasm SIMD) runner executed inside an ephemeral sub-Worker.
 *
 * Fetches the selected Wasm build once per ephemeral Worker lifetime with download
 * progress reporting and keeps the most recent `InferenceSession` keyed by the host's model
 * identity, so repeated calls (e.g. Python `sess.run` in a loop) neither resend the model nor
 * recreate the session until the Worker idles out and releases all GPU/Wasm memory.
 */
import type { InferenceSession, Tensor } from 'onnxruntime-web'
import { onnxVariant } from './variant.ts'
import {
  DownloadProgressTracker,
  readResponseBytes,
  type DownloadReporter,
} from '../../vm/fetch-progress.ts'
import {
  decodeNpz,
  encodeNpz,
  tensorFromJsonValue,
  tensorToJsonValue,
  type OnnxNumericType,
  type OnnxTypedArray,
  type TensorData,
} from './npy.ts'

export type OnnxProviderChoice = 'auto' | 'webgpu' | 'wasm'

export interface OnnxExternalData {
  readonly path: string
  readonly data: Uint8Array
}

/** Host model identity; `bytes` is sent only after the Worker answers `modelMissing`. */
export interface OnnxModelRef {
  readonly key: string
  readonly bytes?: Uint8Array
  readonly externalData?: readonly OnnxExternalData[]
}

export type OnnxRunRequest =
  | {
    readonly op: 'info'
  }
  | {
    readonly op: 'inspect'
    readonly wasmUrl: string
    readonly model: OnnxModelRef
    readonly provider: OnnxProviderChoice
  }
  | {
    readonly op: 'run'
    readonly wasmUrl: string
    readonly model: OnnxModelRef
    readonly inputBytes: Uint8Array
    readonly inputFormat: 'npz' | 'json'
    readonly outputFormat: 'npz' | 'json'
    readonly outputNames?: readonly string[]
    readonly provider: OnnxProviderChoice
  }

export interface OnnxInfoPayload {
  readonly version: string
  readonly webgpuAvailable: boolean
  readonly providers: readonly string[]
  readonly adapterInfo?: Record<string, string>
}

export interface OnnxInspectPayload {
  readonly provider: string
  readonly inputNames: readonly string[]
  readonly outputNames: readonly string[]
  readonly inputs: readonly { readonly name: string; readonly type?: string; readonly shape?: readonly (number | string)[] }[]
  readonly outputs: readonly { readonly name: string; readonly type?: string; readonly shape?: readonly (number | string)[] }[]
}

export interface OnnxRunResponse {
  readonly ok: boolean
  readonly error?: string
  /** The Worker has no session for `model.key`; resend the request with `model.bytes`. */
  readonly modelMissing?: boolean
  readonly info?: OnnxInfoPayload
  readonly inspect?: OnnxInspectPayload
  readonly outputBytes?: Uint8Array
  readonly usedProvider?: string
}

let wasmReady: Promise<void> | null = null

const ort = onnxVariant === 'jspi' ? await import('onnxruntime-web/jspi') : await import('onnxruntime-web/webgpu')

// Single-threaded: ORT's pthread Workers load its Emscripten glue by URL, which is bundled into
// `onnx-worker.js` here; threads would also need cross-origin isolation the app does not have.
ort.env.wasm.numThreads = 1

function initWasm(wasmUrl: string, reporter?: DownloadReporter): Promise<void> {
  wasmReady ??= (async () => {
    if (wasmUrl.startsWith('file://')) {
      const { readFile } = await import('node:fs/promises')
      const { fileURLToPath } = await import('node:url')
      const buf = await readFile(fileURLToPath(wasmUrl))
      ort.env.wasm.wasmBinary = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      return
    }
    const tracker = new DownloadProgressTracker('[onnx]', 'ONNX Runtime', reporter, { expectedResponses: 1 })
    tracker.start()
    const res = await fetch(wasmUrl, { cache: 'force-cache' })
    if (!res.ok) throw new Error(`Failed to fetch ONNX Runtime WASM (${String(res.status)}) from ${wasmUrl}`)
    ort.env.wasm.wasmBinary = await readResponseBytes(res, tracker)
    tracker.initializing()
  })()
  wasmReady.catch(() => { wasmReady = null })
  return wasmReady
}

let gpuProbe: Promise<{ available: boolean; adapterInfo?: Record<string, string> }> | null = null

function detectWebGpu(): Promise<{ available: boolean; adapterInfo?: Record<string, string> }> {
  gpuProbe ??= (async () => {
    // Both ORT builds read GPUDevice.adapterInfo during WebGPU initialization.
    if (typeof GPUDevice === 'undefined' || !('adapterInfo' in GPUDevice.prototype)) return { available: false }
    const nav = globalThis.navigator as { gpu?: { requestAdapter(): Promise<{ info?: Record<string, string> } | null> } } | undefined
    const adapter = await nav?.gpu?.requestAdapter().catch(() => null)
    if (!adapter) return { available: false }
    const info: Record<string, string> = {}
    for (const [k, v] of Object.entries(adapter.info ?? {})) {
      if (typeof v === 'string' && v) info[k] = v
    }
    return { available: true, ...(Object.keys(info).length > 0 ? { adapterInfo: info } : {}) }
  })()
  return gpuProbe
}

interface CachedSession {
  readonly key: string
  readonly provider: string
  readonly session: InferenceSession
}

let lastSession: CachedSession | null = null

/** Returns `null` when the model is not cached and the request carries no model bytes. */
async function getSession(model: OnnxModelRef, choice: OnnxProviderChoice): Promise<CachedSession | null> {
  const key = `${choice}|${model.key}`
  if (lastSession?.key === key) return lastSession
  if (model.bytes === undefined) return null
  if (lastSession !== null) {
    await lastSession.session.release().catch(() => {})
    lastSession = null
  }
  const gpu = choice !== 'wasm' && (await detectWebGpu()).available
  if (choice === 'webgpu' && !gpu) {
    throw new Error('WebGPU is not available in this browser/Worker; use --provider auto or --provider wasm')
  }
  // ORT drops an execution provider that fails to initialize and continues with the next one.
  const providers: ('webgpu' | 'wasm')[] = gpu ? (choice === 'auto' ? ['webgpu', 'wasm'] : ['webgpu']) : ['wasm']
  const session = await ort.InferenceSession.create(model.bytes, {
    executionProviders: providers,
    ...(model.externalData?.length ? { externalData: [...model.externalData] } : {}),
  })
  ort.env.wasm.wasmBinary = undefined
  lastSession = { key, provider: providers[0]!, session }
  return lastSession
}

function fromOrtTensor(t: Tensor): TensorData {
  const raw = t.data
  if (!ArrayBuffer.isView(raw)) throw new Error(`Unsupported output tensor type "${t.type}"`)
  // ORT returns `Float16Array` where the engine has it; the `.npy` codec carries float16 as raw `Uint16Array` bits.
  const data = t.type === 'float16' ? new Uint16Array(raw.buffer, raw.byteOffset, raw.length) : raw as OnnxTypedArray
  return { type: t.type as OnnxNumericType, dims: [...t.dims], data }
}

function metadataEntries(
  names: readonly string[],
  meta: readonly InferenceSession.ValueMetadata[] | undefined,
): { name: string; type?: string; shape?: readonly (number | string)[] }[] {
  return names.map((name, i) => {
    const m = meta?.[i]
    return m?.isTensor ? { name, type: m.type, shape: [...m.shape] } : { name }
  })
}

function decodeInputs(bytes: Uint8Array, format: 'npz' | 'json'): Record<string, TensorData> {
  if (format === 'npz') return decodeNpz(bytes)
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON input must be an object mapping input tensor names to tensors')
  }
  return Object.fromEntries(Object.entries(parsed).map(([name, value]) => [name, tensorFromJsonValue(name, value)]))
}

function encodeOutputs(tensors: Record<string, TensorData>, format: 'npz' | 'json'): Uint8Array {
  if (format === 'npz') return encodeNpz(tensors)
  const json = Object.fromEntries(Object.entries(tensors).map(([name, t]) => [name, tensorToJsonValue(t)]))
  return new TextEncoder().encode(`${JSON.stringify(json)}\n`)
}

export async function runOnnxInWorker(
  req: OnnxRunRequest,
  reporter?: DownloadReporter,
): Promise<OnnxRunResponse> {
  try {
    if (req.op === 'info') {
      const gpu = await detectWebGpu()
      return {
        ok: true,
        info: {
          version: ort.env.versions.web ?? ort.env.versions.common ?? 'unknown',
          webgpuAvailable: gpu.available,
          providers: gpu.available ? ['webgpu', 'wasm'] : ['wasm'],
          ...(gpu.adapterInfo ? { adapterInfo: gpu.adapterInfo } : {}),
        },
      }
    }

    if (req.model.bytes !== undefined) await initWasm(req.wasmUrl, reporter)
    const cached = await getSession(req.model, req.provider)
    if (cached === null) return { ok: false, modelMissing: true }
    const { session, provider } = cached

    if (req.op === 'inspect') {
      return {
        ok: true,
        inspect: {
          provider,
          inputNames: [...session.inputNames],
          outputNames: [...session.outputNames],
          inputs: metadataEntries(session.inputNames, session.inputMetadata),
          outputs: metadataEntries(session.outputNames, session.outputMetadata),
        },
      }
    }

    const feeds: Record<string, Tensor> = {}
    for (const [name, t] of Object.entries(decodeInputs(req.inputBytes, req.inputFormat))) {
      feeds[name] = new ort.Tensor(t.type, t.data, t.dims)
    }
    const results = req.outputNames?.length ? await session.run(feeds, [...req.outputNames]) : await session.run(feeds)
    const outTensors: Record<string, TensorData> = {}
    for (const [name, tensor] of Object.entries(results)) {
      outTensors[name] = fromOrtTensor(tensor)
      tensor.dispose()
    }
    for (const tensor of Object.values(feeds)) tensor.dispose()

    return { ok: true, outputBytes: encodeOutputs(outTensors, req.outputFormat), usedProvider: provider }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
