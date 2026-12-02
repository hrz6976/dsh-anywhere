/**
 * Minimal NumPy `.npy` / `.npz` codec for binary tensor exchange between the Linux guest
 * (Python/NumPy or CLI) and the host `onnxruntime-web` sub-Worker.
 */
import { unzipSync, zipSync } from 'fflate'

export type OnnxNumericType =
  | 'float32'
  | 'float64'
  | 'float16'
  | 'int8'
  | 'uint8'
  | 'int16'
  | 'uint16'
  | 'int32'
  | 'uint32'
  | 'int64'
  | 'uint64'
  | 'bool'

export type OnnxTypedArray =
  | Float32Array
  | Float64Array
  | Int8Array
  | Uint8Array
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | BigInt64Array
  | BigUint64Array

export interface TensorData {
  readonly type: OnnxNumericType
  readonly dims: readonly number[]
  readonly data: OnnxTypedArray
}

const NPY_MAGIC = new Uint8Array([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59]) // \x93NUMPY
const encoder = new TextEncoder()
const decoder = new TextDecoder('latin1')

const TYPE_TO_DESCR: Record<OnnxNumericType, string> = {
  float32: '<f4',
  float64: '<f8',
  float16: '<f2',
  int8: '|i1',
  uint8: '|u1',
  int16: '<i2',
  uint16: '<u2',
  int32: '<i4',
  uint32: '<u4',
  int64: '<i8',
  uint64: '<u8',
  bool: '|b1',
}

/** NumPy writes little-endian `<` (or `|` for single-byte types); that is all we accept. */
const DESCR_TO_TYPE = Object.fromEntries(
  Object.entries(TYPE_TO_DESCR).map(([type, descr]) => [descr, type as OnnxNumericType]),
)

function bytesPerElement(type: OnnxNumericType): number {
  switch (type) {
    case 'int8': case 'uint8': case 'bool': return 1
    case 'float16': case 'int16': case 'uint16': return 2
    case 'float32': case 'int32': case 'uint32': return 4
    case 'float64': case 'int64': case 'uint64': return 8
  }
}

function createTypedArray(type: OnnxNumericType, buffer: ArrayBuffer, count: number): OnnxTypedArray {
  switch (type) {
    case 'float32': return new Float32Array(buffer, 0, count)
    case 'float64': return new Float64Array(buffer, 0, count)
    case 'float16': return new Uint16Array(buffer, 0, count)
    case 'int8': return new Int8Array(buffer, 0, count)
    case 'uint8': case 'bool': return new Uint8Array(buffer, 0, count)
    case 'int16': return new Int16Array(buffer, 0, count)
    case 'uint16': return new Uint16Array(buffer, 0, count)
    case 'int32': return new Int32Array(buffer, 0, count)
    case 'uint32': return new Uint32Array(buffer, 0, count)
    case 'int64': return new BigInt64Array(buffer, 0, count)
    case 'uint64': return new BigUint64Array(buffer, 0, count)
  }
}

export function decodeNpy(bytes: Uint8Array): TensorData {
  if (bytes.byteLength < 10) throw new Error('Invalid .npy: file too short')
  for (let i = 0; i < NPY_MAGIC.length; i += 1) {
    if (bytes[i] !== NPY_MAGIC[i]) throw new Error('Invalid .npy: bad magic header')
  }
  const major = bytes[6]!
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let headerLen: number
  let headerStart: number
  if (major === 1) {
    headerLen = view.getUint16(8, true)
    headerStart = 10
  } else if (major === 2 || major === 3) {
    headerLen = view.getUint32(8, true)
    headerStart = 12
  } else {
    throw new Error(`Unsupported .npy version ${String(major)}`)
  }
  const dataOffset = headerStart + headerLen
  if (dataOffset > bytes.byteLength) throw new Error('Invalid .npy: truncated header')

  const header = decoder.decode(bytes.subarray(headerStart, dataOffset))
  const descrMatch = /'descr'\s*:\s*'([^']+)'/.exec(header)
  if (!descrMatch) throw new Error(`Invalid .npy header (missing descr): ${header.trim()}`)
  const descr = descrMatch[1]!
  const type = DESCR_TO_TYPE[descr]
  if (!type) throw new Error(`Unsupported .npy dtype "${descr}"`)

  const fortranMatch = /'fortran_order'\s*:\s*(True|False)/.exec(header)
  if (fortranMatch?.[1] === 'True') {
    throw new Error('Fortran-order .npy arrays are not supported; pass C-contiguous arrays (np.ascontiguousarray)')
  }

  const shapeMatch = /'shape'\s*:\s*\(([^)]*)\)/.exec(header)
  if (!shapeMatch) throw new Error(`Invalid .npy header (missing shape): ${header.trim()}`)
  const rawDims = shapeMatch[1]!.split(',').map(s => s.trim()).filter(Boolean)
  const dims = rawDims.map(s => {
    const n = Number.parseInt(s, 10)
    if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid .npy dimension "${s}"`)
    return n
  })

  const count = dims.reduce((acc, d) => acc * d, 1)
  const expectedBytes = count * bytesPerElement(type)
  const payload = bytes.subarray(dataOffset)
  if (payload.byteLength < expectedBytes) {
    throw new Error(`Invalid .npy: expected ${String(expectedBytes)} data bytes, got ${String(payload.byteLength)}`)
  }
  // Copy into a cleanly aligned ArrayBuffer for TypedArray views.
  const aligned = new ArrayBuffer(expectedBytes)
  new Uint8Array(aligned).set(payload.subarray(0, expectedBytes))
  return { type, dims, data: createTypedArray(type, aligned, count) }
}

export function encodeNpy(tensor: TensorData): Uint8Array {
  const descr = TYPE_TO_DESCR[tensor.type]
  const shapeStr = tensor.dims.length === 0
    ? '()'
    : tensor.dims.length === 1
      ? `(${String(tensor.dims[0])},)`
      : `(${tensor.dims.join(', ')})`
  const baseHeader = `{'descr': '${descr}', 'fortran_order': False, 'shape': ${shapeStr}, }`
  // v1.0 header: 6 magic + 2 version + 2 headerLen + headerBytes padded with spaces + '\n' to 64-byte alignment
  const rawHeaderBytes = encoder.encode(baseHeader)
  const preambleLen = 10
  const unpaddedLen = preambleLen + rawHeaderBytes.byteLength + 1
  const padLen = (64 - (unpaddedLen % 64)) % 64
  const headerLen = rawHeaderBytes.byteLength + padLen + 1
  if (headerLen > 0xffff) throw new Error('Tensor header exceeds .npy v1.0 limit')

  const dataView = new Uint8Array(tensor.data.buffer, tensor.data.byteOffset, tensor.data.byteLength)
  const out = new Uint8Array(preambleLen + headerLen + dataView.byteLength)
  out.set(NPY_MAGIC, 0)
  out[6] = 1
  out[7] = 0
  new DataView(out.buffer).setUint16(8, headerLen, true)
  out.set(rawHeaderBytes, preambleLen)
  out.fill(0x20, preambleLen + rawHeaderBytes.byteLength, preambleLen + headerLen - 1)
  out[preambleLen + headerLen - 1] = 0x0a
  out.set(dataView, preambleLen + headerLen)
  return out
}

export function decodeNpz(bytes: Uint8Array): Record<string, TensorData> {
  const entries = unzipSync(bytes)
  const result: Record<string, TensorData> = {}
  for (const [entryName, entryBytes] of Object.entries(entries)) {
    if (!entryName.endsWith('.npy')) continue
    const tensorName = entryName.slice(0, -4)
    result[tensorName] = decodeNpy(entryBytes)
  }
  return result
}

export function encodeNpz(tensors: Record<string, TensorData>): Uint8Array {
  const entries: Record<string, Uint8Array> = {}
  for (const [name, tensor] of Object.entries(tensors)) {
    entries[`${name}.npy`] = encodeNpy(tensor)
  }
  return zipSync(entries, { level: 0 })
}

export function tensorFromJsonValue(name: string, value: unknown): TensorData {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Input "${name}": expected { type, dims, data }`)
  }
  const obj = value as { type?: unknown; dims?: unknown; data?: unknown }
  const type = (typeof obj.type === 'string' ? obj.type : 'float32') as OnnxNumericType
  if (!(type in TYPE_TO_DESCR)) throw new Error(`Input "${name}": unsupported tensor type "${String(obj.type)}"`)
  if (!Array.isArray(obj.dims) || !obj.dims.every(d => typeof d === 'number' && Number.isInteger(d) && d >= 0)) {
    throw new Error(`Input "${name}": dims must be an array of non-negative integers`)
  }
  if (!Array.isArray(obj.data)) throw new Error(`Input "${name}": data must be an array`)
  const dims = obj.dims as number[]
  const count = dims.reduce((acc, d) => acc * d, 1)
  if (obj.data.length !== count) {
    throw new Error(`Input "${name}": data length ${String(obj.data.length)} does not match dims [${dims.join(', ')}]`)
  }
  const arr = createTypedArray(type, new ArrayBuffer(count * bytesPerElement(type)), count)
  if (arr instanceof BigInt64Array || arr instanceof BigUint64Array) {
    for (let i = 0; i < count; i += 1) arr[i] = BigInt(obj.data[i] as string | number | bigint)
  } else if (type === 'bool') {
    for (let i = 0; i < count; i += 1) arr[i] = obj.data[i] ? 1 : 0
  } else {
    for (let i = 0; i < count; i += 1) arr[i] = Number(obj.data[i])
  }
  return { type, dims, data: arr }
}

export function tensorToJsonValue(tensor: TensorData): { type: OnnxNumericType; dims: readonly number[]; data: (number | string | boolean)[] } {
  const data: (number | string | boolean)[] = []
  if (tensor.data instanceof BigInt64Array || tensor.data instanceof BigUint64Array) {
    for (let i = 0; i < tensor.data.length; i += 1) data.push(tensor.data[i]!.toString())
  } else if (tensor.type === 'bool') {
    for (let i = 0; i < tensor.data.length; i += 1) data.push(tensor.data[i] !== 0)
  } else {
    for (let i = 0; i < tensor.data.length; i += 1) data.push(tensor.data[i]!)
  }
  return { type: tensor.type, dims: [...tensor.dims], data }
}
