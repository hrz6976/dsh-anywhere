/**
 * Browser WASM runtime wrapper for `easytier-core` (`prebuilds/easytier.wasm.gz`).
 *
 * Reuses upstream's `WasiClock`, `WasiPreview1`, and `WebSocketHost` shims from
 * `vendor/easytier/easytier-js/runtime/src` and drives both the VM packet tunnel
 * and the TCP and UDP smoltcp data-plane exports (ABI v4).
 */
import { WasiClock } from '#easytier-runtime/wasi-clock.ts'
import { WasiPreview1 } from '#easytier-runtime/wasi-preview1.ts'
import {
  WebSocketHost,
  type EasyTierCoreEvent,
  type RuntimeWebSocket,
  type WebSocketHostHealth,
} from '#easytier-runtime/websocket-host.ts'
import { VM_ASSET_CACHE } from '../../shared/protocol.ts'
import { parseIpv4Uint32 } from './protocol.ts'

const CORE_CONFIG_VERSION = 14
const HOST_TUNNEL_ABI_VERSION = 1
const DATA_PLANE_ABI_VERSION = 4
const DATA_PLANE_TCP_CAPABILITY = 1n << 1n
const DATA_PLANE_UDP_CAPABILITY = 1n << 2n
const PACKET_SINK_HANDLE = 1n
const EVENT_SINK_HANDLE = 2n
const INSTANCE_RUNNING = 2
const INSTANCE_STOPPED = 4
const NO_DEADLINE = 0x7fff_ffff_ffff_ffffn
const INFINITE_TIMEOUT = 0xffff_ffff_ffff_ffffn
const MAX_ZERO_DEADLINE_DRIVES = 64
const MAX_START_DRIVES = 512
const MAX_STOP_DRIVES = 512

const COMPLETION_RECORD_LEN = 12
const COMPLETION_BATCH_SIZE = 64
const SOCKET_ADDRESS_LEN = 27
const STREAM_RESULT_LEN = 8 + SOCKET_ADDRESS_LEN * 2
const UDP_BIND_RESULT_LEN = 8 + SOCKET_ADDRESS_LEN
const TCP_READ_METADATA_LEN = 1
const UDP_RECEIVE_METADATA_LEN = SOCKET_ADDRESS_LEN + 1

const OP_TCP_CONNECT = 1
const OP_TCP_READ = 4
const OP_TCP_WRITE = 5
const OP_UDP_BIND = 6
const OP_UDP_RECEIVE = 7
const OP_UDP_SEND = 8
const OP_TCP_SHUTDOWN_WRITE = 9

type WasmValue = number | bigint
type WasmCallable = (...args: WasmValue[]) => WasmValue
type PromisingExport = (...args: WasmValue[]) => Promise<WasmValue>

interface JspiWebAssembly {
  Suspending?: new (fn: (...args: never[]) => Promise<number>) => unknown
  promising?: (fn: WasmCallable) => PromisingExport
}

export function supportsEasyTierJspi(): boolean {
  const wa = WebAssembly as unknown as JspiWebAssembly
  return typeof wa.Suspending === 'function' && typeof wa.promising === 'function'
}

interface CoreExports {
  memory: WebAssembly.Memory
  _start: WasmCallable
  easytier_buffer_alloc: WasmCallable
  easytier_buffer_free: WasmCallable
  easytier_instance_create: WasmCallable
  easytier_instance_start: WasmCallable
  easytier_instance_stop: WasmCallable
  easytier_instance_send_packet: WasmCallable
  easytier_instance_drive: WasmCallable
  easytier_instance_notify_completions: WasmCallable
  easytier_instance_state: WasmCallable
  easytier_instance_link_rtt_us: WasmCallable
  easytier_instance_exit_ipv4: WasmCallable
  easytier_instance_next_deadline_millis: WasmCallable
  easytier_instance_error_len: WasmCallable
  easytier_instance_error_copy: WasmCallable
  easytier_instance_drop: WasmCallable
  easytier_host_tunnel_abi_version: WasmCallable
  easytier_data_plane_abi_version: WasmCallable
  easytier_data_plane_capabilities: WasmCallable
  easytier_data_plane_tcp_connect_submit: WasmCallable
  easytier_data_plane_tcp_read_submit: WasmCallable
  easytier_data_plane_tcp_write_submit: WasmCallable
  easytier_data_plane_tcp_shutdown_write_submit: WasmCallable
  easytier_data_plane_udp_bind_submit: WasmCallable
  easytier_data_plane_udp_receive_submit: WasmCallable
  easytier_data_plane_udp_send_submit: WasmCallable
  easytier_data_plane_completion_drain: WasmCallable
  easytier_data_plane_result_size: WasmCallable
  easytier_data_plane_tcp_connect_result_take: WasmCallable
  easytier_data_plane_tcp_read_result_take: WasmCallable
  easytier_data_plane_tcp_write_result_take: WasmCallable
  easytier_data_plane_tcp_shutdown_write_result_take: WasmCallable
  easytier_data_plane_udp_bind_result_take: WasmCallable
  easytier_data_plane_udp_receive_result_take: WasmCallable
  easytier_data_plane_udp_send_result_take: WasmCallable
  easytier_data_plane_operation_free: WasmCallable
  easytier_data_plane_resource_close: WasmCallable
}

interface PromisingExports {
  start: PromisingExport
  bufferAlloc: PromisingExport
  bufferFree: PromisingExport
  instanceCreate: PromisingExport
  instanceStart: PromisingExport
  instanceStop: PromisingExport
  instanceSendPacket: PromisingExport
  instanceDrive: PromisingExport
  notifyCompletions: PromisingExport
  instanceState: PromisingExport
  linkRttUs: PromisingExport
  exitIpv4: PromisingExport
  nextDeadlineMillis: PromisingExport
  errorLength: PromisingExport
  errorCopy: PromisingExport
  instanceDrop: PromisingExport
  tunnelAbiVersion: PromisingExport
  dpAbiVersion: PromisingExport
  dpCapabilities: PromisingExport
  dpTcpConnectSubmit: PromisingExport
  dpTcpReadSubmit: PromisingExport
  dpTcpWriteSubmit: PromisingExport
  dpTcpShutdownWriteSubmit: PromisingExport
  dpUdpBindSubmit: PromisingExport
  dpUdpReceiveSubmit: PromisingExport
  dpUdpSendSubmit: PromisingExport
  dpCompletionDrain: PromisingExport
  dpResultSize: PromisingExport
  dpTcpConnectResultTake: PromisingExport
  dpTcpReadResultTake: PromisingExport
  dpTcpWriteResultTake: PromisingExport
  dpTcpShutdownWriteResultTake: PromisingExport
  dpUdpBindResultTake: PromisingExport
  dpUdpReceiveResultTake: PromisingExport
  dpUdpSendResultTake: PromisingExport
  dpOperationFree: PromisingExport
  dpResourceClose: PromisingExport
}

export interface EasyTierIpv4Addr {
  readonly ipv4: string
  readonly port: number
}

export interface EasyTierTcpStreamHandle {
  readonly localAddress: EasyTierIpv4Addr
  readonly peerAddress: EasyTierIpv4Addr
  read(maxLength?: number): Promise<{ data: Uint8Array; eof: boolean }>
  write(data: Uint8Array): Promise<number>
  shutdownWrite(): Promise<void>
  close(): Promise<void>
}

export interface EasyTierUdpSocketHandle {
  readonly localAddress: EasyTierIpv4Addr
  send(data: Uint8Array, peerIpv4: string, peerPort: number): Promise<number>
  receive(maxLength?: number): Promise<{ data: Uint8Array; peerAddress: EasyTierIpv4Addr; truncated: boolean }>
  close(): Promise<void>
}

export interface EasyTierRuntimeHealth extends WebSocketHostHealth {
  readonly state: number
}

interface PendingOp<T> {
  readonly kind: number
  resolve: (value: T) => void
  reject: (err: unknown) => void
  take: (op: bigint) => Promise<T>
}

function readU16(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(offset, false)
}

function readU64(bytes: Uint8Array, offset: number): bigint {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(offset, false)
}

function encodeIpv4SocketAddress(ipv4: string, port: number): Uint8Array {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid IPv4 port: ${String(port)}`)
  }
  const octets = ipv4.split('.').map(Number)
  if (octets.length !== 4 || octets.some(o => !Number.isInteger(o) || o < 0 || o > 255)) {
    throw new Error(`Invalid IPv4 address: ${ipv4}`)
  }
  const encoded = new Uint8Array(SOCKET_ADDRESS_LEN)
  encoded[0] = 4
  encoded.set(octets, 1)
  new DataView(encoded.buffer).setUint16(17, port, false)
  return encoded
}

function decodeIpv4SocketAddress(bytes: Uint8Array, offset: number): EasyTierIpv4Addr {
  if (bytes[offset] !== 4) {
    throw new Error('EasyTier guest returned a non-IPv4 socket address')
  }
  const octets = bytes.subarray(offset + 1, offset + 5)
  const port = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(offset + 17, false)
  return { ipv4: Array.from(octets).join('.'), port }
}

function timeoutArg(ms: number | undefined): bigint {
  if (ms === undefined) return INFINITE_TIMEOUT
  if (!Number.isSafeInteger(ms) || ms < 0) throw new Error(`Invalid timeout: ${String(ms)}`)
  return BigInt(ms)
}

function trackProgressStream(
  body: ReadableStream<Uint8Array>,
  total: number,
  onProgress?: (loaded: number, total: number) => void,
): ReadableStream<Uint8Array> {
  if (!onProgress) return body
  let loaded = 0
  let lastEmit = -Infinity
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      loaded += chunk.byteLength
      const now = performance.now()
      if (now - lastEmit >= 100) {
        onProgress(loaded, total || loaded)
        lastEmit = now
      }
      controller.enqueue(chunk)
    },
    flush() {
      onProgress(loaded, total || loaded)
    },
  }))
}

async function fetchCachedResponse(url: string): Promise<Response> {
  if (typeof caches !== 'undefined') {
    const cache = await caches.open(VM_ASSET_CACHE)
    const cached = await cache.match(url)
    if (cached?.ok) return cached
    const res = await fetch(url)
    if (!res.ok) throw new Error(`Failed to fetch ${url}: HTTP ${String(res.status)}`)
    void cache.put(url, res.clone()).catch(() => {})
    return res
  }
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Failed to fetch ${url}: HTTP ${String(res.status)}`)
  return res
}

/** Fetch, cache, decompress, and compile `easytier.wasm.gz` into a reusable `WebAssembly.Module`. */
export async function compileEasyTierWasm(options: {
  readonly url: string
  readonly expectedBytes?: number
  readonly onProgress?: (loaded: number, total: number) => void
}): Promise<WebAssembly.Module> {
  const res = await fetchCachedResponse(options.url)
  const total = Number(res.headers.get('content-length') || options.expectedBytes || 0)
  const isGzipped = options.url.endsWith('.gz')
  if (isGzipped) {
    if (res.body !== null && typeof DecompressionStream === 'function') {
      const tracked = trackProgressStream(res.body, total, options.onProgress)
      const decompressed = tracked.pipeThrough(
        new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
      )
      const wasmRes = new Response(decompressed, { headers: { 'content-type': 'application/wasm' } })
      if (typeof WebAssembly.compileStreaming === 'function') {
        return await WebAssembly.compileStreaming(wasmRes)
      }
      return await WebAssembly.compile(await wasmRes.arrayBuffer())
    }
    const { gunzipSync } = await import('fflate')
    const gzBuf = new Uint8Array(await res.arrayBuffer())
    options.onProgress?.(gzBuf.byteLength, gzBuf.byteLength)
    return await WebAssembly.compile(gunzipSync(gzBuf) as BufferSource)
  }
  const buf = await res.arrayBuffer()
  options.onProgress?.(buf.byteLength, buf.byteLength)
  return await WebAssembly.compile(buf)
}

export class EasyTierWasmRuntime {
  private readonly host: WebSocketHost
  readonly ready: Promise<void>

  private instanceHandle = 0n
  private exports: PromisingExports | undefined
  private memory: WebAssembly.Memory | undefined
  private clock: WasiClock | undefined
  private serial: Promise<void> = Promise.resolve()
  private timer: ReturnType<typeof setTimeout> | undefined
  private timerGeneration = 0
  private timerDueAt: number | undefined
  private armRequest = 0
  private pumpQueued = false
  private completionRequested = false
  private lastError: unknown
  private stopping = false
  private stopPromise: Promise<void> | undefined
  private readonly pendingOps = new Map<bigint, PendingOp<unknown>>()
  private udpSupported = false

  constructor(
    private readonly module: WebAssembly.Module,
    private readonly tomlConfig: string,
    outboundWebSocketFactory: (url: string) => RuntimeWebSocket = url => new WebSocket(url) as unknown as RuntimeWebSocket,
    onEvent?: (event: EasyTierCoreEvent) => void,
    private readonly onPacket?: (packet: Uint8Array<ArrayBuffer>) => void,
  ) {
    this.host = new WebSocketHost(outboundWebSocketFactory, onEvent)
    this.ready = this.enqueue(() => this.initialize())
    this.host.setWakeGuest(() => { this.requestHostCompletion() })
  }

  async sendPackets(packets: Uint8Array[]): Promise<void> {
    await this.ready
    await this.enqueue(async () => {
      this.requireRunning()
      for (const packet of packets) {
        const ptr = await this.copyIntoGuest(packet)
        try {
          const status = await this.call('instanceSendPacket', [this.instanceHandle, ptr, packet.byteLength])
          await this.requireSuccess(Number(status), 'send IP packet')
        } finally {
          await this.call('bufferFree', [ptr])
        }
      }
      await this.driveUntilIdle()
      this.armNextDrive()
    })
  }

  async linkLatencyMs(): Promise<number | null> {
    await this.ready
    return this.enqueue(async () => {
      this.requireRunning()
      const us = Number(await this.call('linkRttUs', [this.instanceHandle]))
      return us > 0 ? us / 1000 : null
    })
  }

  async exitFor(ipv4: string): Promise<string | null> {
    const dst = parseIpv4Uint32(ipv4)
    if (dst === null) return null
    await this.ready
    return this.enqueue(async () => {
      this.requireRunning()
      const ip = Number(await this.call('exitIpv4', [this.instanceHandle, dst])) >>> 0
      return ip ? [ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255].join('.') : null
    })
  }

  async health(): Promise<EasyTierRuntimeHealth> {
    await this.ready
    return await this.enqueue(async () => ({
      state: Number(await this.call('instanceState', [this.instanceHandle])),
      ...this.host.health(),
    }))
  }

  async connectTcp(ipv4: string, port: number, timeoutMs?: number): Promise<EasyTierTcpStreamHandle> {
    await this.ready
    this.requireRunning()
    const addrBytes = encodeIpv4SocketAddress(ipv4, port)
    const { resource, localAddress, peerAddress } = await this.submitDataPlane(
      OP_TCP_CONNECT,
      async (opPtr) => {
        const addrPtr = await this.copyIntoGuest(addrBytes)
        try {
          return Number(await this.call('dpTcpConnectSubmit', [
            this.instanceHandle,
            addrPtr,
            timeoutArg(timeoutMs),
            opPtr,
          ]))
        } finally {
          await this.call('bufferFree', [addrPtr])
        }
      },
      async (op) => {
        const ptr = await this.allocGuest(STREAM_RESULT_LEN)
        try {
          const st = Number(await this.call('dpTcpConnectResultTake', [this.instanceHandle, op, ptr]))
          await this.requireSuccess(st, 'TCP connect result')
          const raw = this.readGuest(ptr, STREAM_RESULT_LEN)
          return {
            resource: readU64(raw, 0),
            localAddress: decodeIpv4SocketAddress(raw, 8),
            peerAddress: decodeIpv4SocketAddress(raw, 8 + SOCKET_ADDRESS_LEN),
          }
        } finally {
          await this.call('bufferFree', [ptr])
        }
      },
    )

    let closed = false
    let writeShutdown: Promise<void> | undefined
    return {
      localAddress,
      peerAddress,
      read: (maxLength = 64 * 1024) => {
        if (closed) return Promise.reject(new Error('TCP stream is closed'))
        return this.readTcp(resource, maxLength)
      },
      write: (data: Uint8Array) => {
        if (closed) return Promise.reject(new Error('TCP stream is closed'))
        if (writeShutdown !== undefined) return Promise.reject(new Error('TCP write side is shut down'))
        return this.writeTcp(resource, data)
      },
      shutdownWrite: () => {
        if (closed) return Promise.reject(new Error('TCP stream is closed'))
        writeShutdown ??= this.shutdownTcpWrite(resource).catch((err: unknown) => {
          writeShutdown = undefined
          throw err
        })
        return writeShutdown
      },
      close: async () => {
        if (closed) return
        closed = true
        await this.closeDataPlaneResource(resource)
      },
    }
  }

  async bindUdp(localPort = 0, timeoutMs?: number): Promise<EasyTierUdpSocketHandle> {
    await this.ready
    this.requireRunning()
    if (!this.udpSupported) {
      throw new Error('EasyTier WASM data plane does not expose UDP')
    }
    const { resource, localAddress } = await this.submitDataPlane(
      OP_UDP_BIND,
      async (opPtr) => Number(await this.call('dpUdpBindSubmit', [
        this.instanceHandle,
        localPort,
        timeoutArg(timeoutMs),
        opPtr,
      ])),
      async (op) => {
        const ptr = await this.allocGuest(UDP_BIND_RESULT_LEN)
        try {
          const st = Number(await this.call('dpUdpBindResultTake', [this.instanceHandle, op, ptr]))
          await this.requireSuccess(st, 'UDP bind result')
          const raw = this.readGuest(ptr, UDP_BIND_RESULT_LEN)
          return {
            resource: readU64(raw, 0),
            localAddress: decodeIpv4SocketAddress(raw, 8),
          }
        } finally {
          await this.call('bufferFree', [ptr])
        }
      },
    )

    let closed = false
    return {
      localAddress,
      send: (data: Uint8Array, peerIpv4: string, peerPort: number) => {
        if (closed) return Promise.reject(new Error('UDP socket is closed'))
        return this.sendUdp(resource, data, peerIpv4, peerPort)
      },
      receive: (maxLength = 65_535) => {
        if (closed) return Promise.reject(new Error('UDP socket is closed'))
        return this.receiveUdp(resource, maxLength)
      },
      close: async () => {
        if (closed) return
        closed = true
        await this.closeDataPlaneResource(resource)
      },
    }
  }

  stop(): Promise<void> {
    if (this.stopPromise !== undefined) return this.stopPromise
    this.stopping = true
    this.armRequest += 1
    this.cancelTimer()
    this.clock?.interrupt()
    const stop = this.ready.then(
      () => this.enqueue(() => this.stopInstance()),
      (err: unknown) => {
        this.releaseResources()
        throw err
      },
    )
    this.stopPromise = stop
    return stop
  }

  // ── Internal Data Plane Ops ──────────────────────────────────────────────

  private readTcp(resource: bigint, maxLength: number): Promise<{ data: Uint8Array; eof: boolean }> {
    return this.submitDataPlane(
      OP_TCP_READ,
      async (opPtr) => Number(await this.call('dpTcpReadSubmit', [
        this.instanceHandle,
        resource,
        maxLength,
        opPtr,
      ])),
      async (op) => {
        const resultLen = Number(await this.call('dpResultSize', [this.instanceHandle, op]))
        await this.requireSuccess(resultLen, 'TCP read result size')
        const dataPtr = resultLen === 0 ? 0 : await this.allocGuest(resultLen)
        const metaPtr = await this.allocGuest(TCP_READ_METADATA_LEN)
        try {
          const readLen = Number(await this.call('dpTcpReadResultTake', [
            this.instanceHandle,
            op,
            dataPtr,
            resultLen,
            metaPtr,
          ]))
          await this.requireSuccess(readLen, 'TCP read result')
          return {
            data: readLen === 0 ? new Uint8Array() : this.readGuest(dataPtr, readLen),
            eof: this.readGuest(metaPtr, 1)[0] === 1,
          }
        } finally {
          if (dataPtr !== 0) await this.call('bufferFree', [dataPtr])
          await this.call('bufferFree', [metaPtr])
        }
      },
    )
  }

  private writeTcp(resource: bigint, data: Uint8Array): Promise<number> {
    return this.submitDataPlane(
      OP_TCP_WRITE,
      async (opPtr) => {
        const dataPtr = data.byteLength === 0 ? 0 : await this.copyIntoGuest(data)
        try {
          return Number(await this.call('dpTcpWriteSubmit', [
            this.instanceHandle,
            resource,
            dataPtr,
            data.byteLength,
            opPtr,
          ]))
        } finally {
          if (dataPtr !== 0) await this.call('bufferFree', [dataPtr])
        }
      },
      async (op) => {
        const written = Number(await this.call('dpTcpWriteResultTake', [this.instanceHandle, op]))
        await this.requireSuccess(written, 'TCP write result')
        return written
      },
    )
  }

  private shutdownTcpWrite(resource: bigint): Promise<void> {
    return this.submitDataPlane(
      OP_TCP_SHUTDOWN_WRITE,
      async (opPtr) => Number(await this.call('dpTcpShutdownWriteSubmit', [
        this.instanceHandle,
        resource,
        opPtr,
      ])),
      async (op) => {
        const st = Number(await this.call('dpTcpShutdownWriteResultTake', [this.instanceHandle, op]))
        await this.requireSuccess(st, 'TCP write shutdown result')
      },
    )
  }

  private sendUdp(resource: bigint, data: Uint8Array, peerIpv4: string, peerPort: number): Promise<number> {
    const addrBytes = encodeIpv4SocketAddress(peerIpv4, peerPort)
    return this.submitDataPlane(
      OP_UDP_SEND,
      async (opPtr) => {
        const addrPtr = await this.copyIntoGuest(addrBytes)
        const dataPtr = data.byteLength === 0 ? 0 : await this.copyIntoGuest(data)
        try {
          return Number(await this.call('dpUdpSendSubmit', [
            this.instanceHandle,
            resource,
            addrPtr,
            dataPtr,
            data.byteLength,
            opPtr,
          ]))
        } finally {
          await this.call('bufferFree', [addrPtr])
          if (dataPtr !== 0) await this.call('bufferFree', [dataPtr])
        }
      },
      async (op) => {
        const sent = Number(await this.call('dpUdpSendResultTake', [this.instanceHandle, op]))
        await this.requireSuccess(sent, 'UDP send result')
        return sent
      },
    )
  }

  private receiveUdp(
    resource: bigint,
    maxLength: number,
  ): Promise<{ data: Uint8Array; peerAddress: EasyTierIpv4Addr; truncated: boolean }> {
    return this.submitDataPlane(
      OP_UDP_RECEIVE,
      async (opPtr) => Number(await this.call('dpUdpReceiveSubmit', [
        this.instanceHandle,
        resource,
        maxLength,
        opPtr,
      ])),
      async (op) => {
        const resultLen = Number(await this.call('dpResultSize', [this.instanceHandle, op]))
        await this.requireSuccess(resultLen, 'UDP receive result size')
        const dataPtr = resultLen === 0 ? 0 : await this.allocGuest(resultLen)
        const metaPtr = await this.allocGuest(UDP_RECEIVE_METADATA_LEN)
        try {
          const readLen = Number(await this.call('dpUdpReceiveResultTake', [
            this.instanceHandle,
            op,
            dataPtr,
            resultLen,
            metaPtr,
          ]))
          await this.requireSuccess(readLen, 'UDP receive result')
          const meta = this.readGuest(metaPtr, UDP_RECEIVE_METADATA_LEN)
          return {
            data: readLen === 0 ? new Uint8Array() : this.readGuest(dataPtr, readLen),
            peerAddress: decodeIpv4SocketAddress(meta, 0),
            truncated: meta[SOCKET_ADDRESS_LEN] === 1,
          }
        } finally {
          if (dataPtr !== 0) await this.call('bufferFree', [dataPtr])
          await this.call('bufferFree', [metaPtr])
        }
      },
    )
  }

  private async closeDataPlaneResource(resource: bigint): Promise<void> {
    if (this.stopping || this.exports === undefined) return
    await this.enqueue(async () => {
      if (this.stopping || this.exports === undefined) return
      const st = Number(await this.call('dpResourceClose', [this.instanceHandle, resource]))
      await this.requireSuccess(st, 'data-plane close')
    })
  }

  private async submitDataPlane<T>(
    kind: number,
    submit: (opPtr: number) => Promise<number>,
    take: (op: bigint) => Promise<T>,
  ): Promise<T> {
    this.requireRunning()
    let resolve!: (value: T) => void
    let reject!: (reason: unknown) => void
    const completion = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    void completion.catch(() => {})

    await this.enqueue(async () => {
      this.requireRunning()
      const opPtr = await this.allocGuest(8)
      try {
        const status = await submit(opPtr)
        await this.requireSuccess(status, 'data-plane submit')
        const op = readU64(this.readGuest(opPtr, 8), 0)
        this.pendingOps.set(op, {
          kind,
          resolve: resolve as (v: unknown) => void,
          reject,
          take,
        })
      } finally {
        await this.call('bufferFree', [opPtr])
      }
      await this.driveUntilIdle()
      this.armNextDrive()
    })
    return await completion
  }

  private async drainDataPlaneCompletions(): Promise<void> {
    if (this.pendingOps.size === 0 || this.exports === undefined) return
    const bufLen = COMPLETION_BATCH_SIZE * COMPLETION_RECORD_LEN
    const ptr = await this.allocGuest(bufLen)
    try {
      for (;;) {
        const count = Number(await this.call('dpCompletionDrain', [
          this.instanceHandle,
          ptr,
          COMPLETION_BATCH_SIZE,
        ]))
        await this.requireSuccess(count, 'data-plane completion drain')
        const records = this.readGuest(ptr, count * COMPLETION_RECORD_LEN)
        for (let i = 0; i < count; i += 1) {
          const offset = i * COMPLETION_RECORD_LEN
          const op = readU64(records, offset)
          const kind = readU16(records, offset + 8)
          const status = readU16(records, offset + 10)
          await this.completeOp(op, kind, status)
        }
        if (count < COMPLETION_BATCH_SIZE) return
      }
    } finally {
      await this.call('bufferFree', [ptr])
    }
  }

  private async completeOp(op: bigint, kind: number, status: number): Promise<void> {
    const pending = this.pendingOps.get(op)
    if (pending === undefined) {
      await this.call('dpOperationFree', [this.instanceHandle, op])
      return
    }
    this.pendingOps.delete(op)
    try {
      if (kind !== pending.kind) {
        throw new Error(`Data-plane operation ${op} completed as kind ${kind}; expected ${pending.kind}`)
      }
      const result = await pending.take(op)
      if (status !== 0) {
        throw new Error(`Data-plane operation ${op} failed with status ${status}`)
      }
      pending.resolve(result)
    } catch (err) {
      pending.reject(err)
    }
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  private async initialize(): Promise<void> {
    if (!supportsEasyTierJspi()) {
      throw new Error('EasyTier requires WebAssembly JSPI support (Chrome/Edge 137+ or Firefox 153+).')
    }

    let instance: WebAssembly.Instance | undefined
    const clock = new WasiClock(() => {
      if (instance === undefined) throw new Error('EasyTier Wasm instance is not initialized')
      return (instance.exports as unknown as CoreExports).memory
    })
    const wasi = new WasiPreview1(clock)
    instance = new WebAssembly.Instance(this.module, {
      wasi_snapshot_preview1: wasi.imports,
      easytier_host: {
        ...this.host.imports,
        // Upstream's WebSocket-only host acknowledges and discards IP packets.
        try_packet_write: (handle: bigint, ptr: number, size: number) => {
          if (handle !== PACKET_SINK_HANDLE) return -3 // HOST_INVALID
          this.onPacket?.(this.readGuest(ptr, size))
          return 0
        },
      },
    })
    const raw = instance.exports as unknown as CoreExports
    this.memory = raw.memory
    this.host.bindMemory(raw.memory)
    wasi.bindMemory(raw.memory)
    this.clock = clock
    this.exports = this.wrapExports(raw)

    await this.call('start', [])

    const tunnelAbi = Number(await this.call('tunnelAbiVersion', []))
    if (tunnelAbi !== HOST_TUNNEL_ABI_VERSION) {
      throw new Error(`Unsupported EasyTier host tunnel ABI ${tunnelAbi}`)
    }

    const createPayload = new TextEncoder().encode(JSON.stringify({
      version: CORE_CONFIG_VERSION,
      config: this.tomlConfig,
      environment: {
        public_ipv4: null,
        interface_ipv4s: [],
        public_ipv6: null,
        interface_ipv6s: [],
        mapped_listeners: [],
        local_ips: [],
        protected_tcp_ports: [],
        preferred_ipv6_sources: [],
      },
    }))
    const cfgPtr = await this.copyIntoGuest(createPayload)
    try {
      this.instanceHandle = BigInt(await this.call('instanceCreate', [
        cfgPtr,
        createPayload.byteLength,
        PACKET_SINK_HANDLE,
        EVENT_SINK_HANDLE,
      ]))
    } finally {
      await this.call('bufferFree', [cfgPtr])
    }
    if (this.instanceHandle === 0n) {
      throw new Error(await this.instanceError('EasyTier instance creation'))
    }

    const dpVersion = Number(await this.call('dpAbiVersion', []))
    if (dpVersion !== DATA_PLANE_ABI_VERSION) {
      throw new Error(`Unsupported EasyTier data-plane ABI ${dpVersion}`)
    }
    const caps = BigInt(await this.call('dpCapabilities', []))
    if ((caps & DATA_PLANE_TCP_CAPABILITY) === 0n) {
      throw new Error('EasyTier WASM build does not include the TCP data plane')
    }
    this.udpSupported = (caps & DATA_PLANE_UDP_CAPABILITY) !== 0n

    const startSt = Number(await this.call('instanceStart', [this.instanceHandle]))
    if (startSt !== 0) {
      throw new Error(await this.instanceError(`EasyTier start (${startSt})`))
    }

    let lastState = 0
    let lastDeadline = NO_DEADLINE
    for (let attempt = 0; attempt < MAX_START_DRIVES; attempt += 1) {
      lastState = Number(await this.call('instanceDrive', [this.instanceHandle]))
      if (lastState === INSTANCE_RUNNING) {
        this.armNextDrive()
        return
      }
      if (lastState < 0) {
        throw new Error(await this.instanceError(`EasyTier drive (${lastState})`))
      }
      lastDeadline = BigInt(await this.call('nextDeadlineMillis', [this.instanceHandle]))
      if (lastDeadline > 0n && lastDeadline !== NO_DEADLINE) {
        const wait = Number(lastDeadline > 1000n ? 1000n : lastDeadline)
        await new Promise<void>(r => { setTimeout(r, wait) })
        this.clock?.advanceMillis(wait)
      }
    }
    throw new Error(`EasyTier did not reach running state (state=${lastState}, deadline=${lastDeadline})`)
  }

  private async stopInstance(): Promise<void> {
    let failure: unknown
    try {
      if (this.instanceHandle !== 0n) {
        const st = Number(await this.call('instanceStop', [this.instanceHandle]))
        if (st !== 0) throw new Error(await this.instanceError(`EasyTier stop (${st})`))
        let lastState = 0
        for (let attempt = 0; attempt < MAX_STOP_DRIVES; attempt += 1) {
          if (this.completionRequested) {
            this.completionRequested = false
            await this.call('notifyCompletions', [this.instanceHandle])
          }
          lastState = Number(await this.call('instanceDrive', [this.instanceHandle]))
          if (lastState < 0) throw new Error(await this.instanceError(`EasyTier stop drive (${lastState})`))
          await this.drainDataPlaneCompletions()
          if (lastState === INSTANCE_STOPPED) break
          const deadline = BigInt(await this.call('nextDeadlineMillis', [this.instanceHandle]))
          if (deadline > 0n && deadline !== NO_DEADLINE) {
            const wait = Number(deadline > 1000n ? 1000n : deadline)
            await new Promise<void>(r => { setTimeout(r, wait) })
            this.clock?.advanceMillis(wait)
          } else if (deadline === NO_DEADLINE) {
            await new Promise<void>(r => { setTimeout(r, 0) })
          }
        }
      }
    } catch (err) {
      failure = err
    }

    try {
      if (this.instanceHandle !== 0n) {
        await this.call('instanceDrop', [this.instanceHandle])
      }
    } catch (err) {
      failure ??= err
    } finally {
      this.releaseResources()
    }
    if (failure !== undefined) throw failure
  }

  private releaseResources(): void {
    this.cancelTimer()
    this.clock?.interrupt()
    const err = new Error('EasyTier runtime stopped')
    for (const op of this.pendingOps.values()) op.reject(err)
    this.pendingOps.clear()
    this.host.shutdown()
    this.instanceHandle = 0n
    this.exports = undefined
    this.memory = undefined
    this.clock = undefined
    this.completionRequested = false
    this.pumpQueued = false
  }

  private requestHostCompletion(): void {
    this.completionRequested = true
    this.clock?.interrupt()
    if (!this.stopping) this.queuePump()
  }

  private queuePump(): void {
    if (this.pumpQueued || this.stopping) return
    this.pumpQueued = true
    void this.ready
      .then(() => this.enqueue(async () => {
        this.pumpQueued = false
        if (this.stopping) return
        if (this.completionRequested) {
          this.completionRequested = false
          const st = Number(await this.call('notifyCompletions', [this.instanceHandle]))
          if (st !== 0) throw new Error(await this.instanceError(`completion notify (${st})`))
        }
        await this.driveUntilIdle()
        this.armNextDrive()
      }))
      .catch((err: unknown) => {
        this.lastError = err
        this.pumpQueued = false
      })
  }

  private async driveUntilIdle(): Promise<void> {
    for (let turn = 0; turn < MAX_ZERO_DEADLINE_DRIVES; turn += 1) {
      const state = Number(await this.call('instanceDrive', [this.instanceHandle]))
      if (state < 0) throw new Error(await this.instanceError(`EasyTier drive (${state})`))
      await this.drainDataPlaneCompletions()
      const deadline = BigInt(await this.call('nextDeadlineMillis', [this.instanceHandle]))
      if (deadline !== 0n) return
    }
  }

  private armNextDrive(): void {
    if (this.stopping) {
      this.cancelTimer()
      return
    }
    const request = ++this.armRequest
    void this.enqueue(async () => {
      if (request !== this.armRequest || this.stopping) return
      const deadline = BigInt(await this.call('nextDeadlineMillis', [this.instanceHandle]))
      if (request !== this.armRequest || this.stopping) return
      if (deadline === NO_DEADLINE) {
        this.cancelTimer()
        return
      }
      const ms = Number(deadline > 2_147_483_647n ? 2_147_483_647n : deadline)
      const dueAt = Date.now() + ms
      if (this.timer !== undefined && this.timerDueAt !== undefined && this.timerDueAt <= dueAt) {
        return
      }
      if (this.timer !== undefined) clearTimeout(this.timer)
      const gen = ++this.timerGeneration
      const timer = setTimeout(() => {
        if (gen !== this.timerGeneration) return
        if (this.timer === timer) {
          this.timer = undefined
          this.timerDueAt = undefined
        }
        this.clock?.syncWallTime()
        this.queuePump()
      }, ms)
      this.timer = timer
      this.timerDueAt = dueAt
    }).catch((err: unknown) => {
      this.lastError = err
    })
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
      this.timerDueAt = undefined
    }
    this.timerGeneration += 1
  }

  private wrapExports(raw: CoreExports): PromisingExports {
    const promising = (WebAssembly as unknown as JspiWebAssembly).promising!
    const w = (fn: WasmCallable): PromisingExport => promising(fn)
    return {
      start: w(raw._start),
      bufferAlloc: w(raw.easytier_buffer_alloc),
      bufferFree: w(raw.easytier_buffer_free),
      instanceCreate: w(raw.easytier_instance_create),
      instanceStart: w(raw.easytier_instance_start),
      instanceStop: w(raw.easytier_instance_stop),
      instanceSendPacket: w(raw.easytier_instance_send_packet),
      instanceDrive: w(raw.easytier_instance_drive),
      notifyCompletions: w(raw.easytier_instance_notify_completions),
      instanceState: w(raw.easytier_instance_state),
      linkRttUs: w(raw.easytier_instance_link_rtt_us),
      exitIpv4: w(raw.easytier_instance_exit_ipv4),
      nextDeadlineMillis: w(raw.easytier_instance_next_deadline_millis),
      errorLength: w(raw.easytier_instance_error_len),
      errorCopy: w(raw.easytier_instance_error_copy),
      instanceDrop: w(raw.easytier_instance_drop),
      tunnelAbiVersion: w(raw.easytier_host_tunnel_abi_version),
      dpAbiVersion: w(raw.easytier_data_plane_abi_version),
      dpCapabilities: w(raw.easytier_data_plane_capabilities),
      dpTcpConnectSubmit: w(raw.easytier_data_plane_tcp_connect_submit),
      dpTcpReadSubmit: w(raw.easytier_data_plane_tcp_read_submit),
      dpTcpWriteSubmit: w(raw.easytier_data_plane_tcp_write_submit),
      dpTcpShutdownWriteSubmit: w(raw.easytier_data_plane_tcp_shutdown_write_submit),
      dpUdpBindSubmit: w(raw.easytier_data_plane_udp_bind_submit),
      dpUdpReceiveSubmit: w(raw.easytier_data_plane_udp_receive_submit),
      dpUdpSendSubmit: w(raw.easytier_data_plane_udp_send_submit),
      dpCompletionDrain: w(raw.easytier_data_plane_completion_drain),
      dpResultSize: w(raw.easytier_data_plane_result_size),
      dpTcpConnectResultTake: w(raw.easytier_data_plane_tcp_connect_result_take),
      dpTcpReadResultTake: w(raw.easytier_data_plane_tcp_read_result_take),
      dpTcpWriteResultTake: w(raw.easytier_data_plane_tcp_write_result_take),
      dpTcpShutdownWriteResultTake: w(raw.easytier_data_plane_tcp_shutdown_write_result_take),
      dpUdpBindResultTake: w(raw.easytier_data_plane_udp_bind_result_take),
      dpUdpReceiveResultTake: w(raw.easytier_data_plane_udp_receive_result_take),
      dpUdpSendResultTake: w(raw.easytier_data_plane_udp_send_result_take),
      dpOperationFree: w(raw.easytier_data_plane_operation_free),
      dpResourceClose: w(raw.easytier_data_plane_resource_close),
    }
  }

  private async allocGuest(length: number): Promise<number> {
    const ptr = Number(await this.call('bufferAlloc', [length]))
    if (ptr === 0) throw new Error('EasyTier guest buffer allocation failed')
    return ptr
  }

  private async copyIntoGuest(bytes: Uint8Array): Promise<number> {
    const ptr = await this.allocGuest(bytes.byteLength)
    new Uint8Array(this.requireMemory().buffer, ptr, bytes.byteLength).set(bytes)
    return ptr
  }

  private readGuest(ptr: number, length: number): Uint8Array<ArrayBuffer> {
    return new Uint8Array(this.requireMemory().buffer, ptr, length).slice()
  }

  private async requireSuccess(status: number, context: string): Promise<void> {
    if (status < 0) throw new Error(await this.instanceError(`${context} (${status})`))
  }

  private async instanceError(context: string): Promise<string> {
    const len = Number(await this.call('errorLength', [this.instanceHandle]))
    if (len <= 0) return `${context} failed`
    const ptr = Number(await this.call('bufferAlloc', [len]))
    if (ptr === 0) return `${context} failed`
    try {
      const copied = Number(await this.call('errorCopy', [this.instanceHandle, ptr, len]))
      if (copied <= 0) return `${context} failed`
      return `${context} failed: ${new TextDecoder().decode(this.readGuest(ptr, copied))}`
    } finally {
      await this.call('bufferFree', [ptr])
    }
  }

  private call(name: keyof PromisingExports, params: WasmValue[]): Promise<WasmValue> {
    if (this.lastError !== undefined) return Promise.reject(this.lastError)
    const fn = this.exports?.[name]
    if (fn === undefined) return Promise.reject(new Error(`EasyTier guest export ${name} unavailable`))
    return fn(...params)
  }

  private requireMemory(): WebAssembly.Memory {
    if (this.memory === undefined) throw new Error('EasyTier guest memory unavailable')
    return this.memory
  }

  private requireRunning(): void {
    if (this.stopping) throw new Error('EasyTier runtime is stopped')
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const next = this.serial.then(op, op)
    this.serial = next.then(() => undefined, () => undefined)
    return next
  }
}
