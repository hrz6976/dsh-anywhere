declare module 'core-js/actual/*' {}
declare module '../../prebuilds/wasm_exec.js' {}

declare module '#unkernel/core/support.ts' {
  export { checkSupport } from 'unkernel/web'
}

declare module '#unkernel/core/worker-protocol.ts' {
  export interface ToWorker {
    readonly t: string
    readonly [k: string]: unknown
  }
  export interface WorkerEndpoint {
    post(msg: unknown, transfer?: Transferable[]): void
    listen(h: { message(data: unknown): void; error(err: Error): void }): void
    terminate(): void
  }
}

declare module '#unkernel/core/devices.ts' {
  import type { NetBackend } from 'unkernel/web'
  export interface DeviceContext {
    readonly module: WebAssembly.Module
    readonly log: (msg: string) => void
    readonly onDiskError: (index: number, error: unknown) => void
    readonly index: number
  }
  export interface DeviceRegistry {
    disks: Record<string, (spec: unknown, ctx: DeviceContext) => unknown>
    backends: Record<string, (spec: unknown, ctx: DeviceContext) => NetBackend>
  }
  export function extendDevices(base: DeviceRegistry, more: Partial<DeviceRegistry>): DeviceRegistry
}

declare module '#unkernel/core/net-fetch.ts' {
  export { fetchRoutes } from 'unkernel/web'
}

declare module '#unkernel/core/net-wisp.ts' {
  export { wispBackend } from 'unkernel/web'
}

declare module '#unkernel/core/tailscale/bytes.ts' {
  export class ChunkQueue {
    readonly length: number
    push(chunk: Uint8Array): void
    take(n: number): Uint8Array
  }
}

declare module '#unkernel/core/net-tunnel.ts' {
  export class RemoteTunnel {
    constructor(post: (packets: Uint8Array[]) => void)
    readonly ipv4: number
    configure(config: {
      ipv4: string; claims: string[]; routes: string[]; names: Record<string, string[]>
      suffixes: string[]; known: boolean; mtu: number
    }): void
    routesIPv4(dst: number): boolean
    resolve(name: string): string[] | null | undefined
    sendPacket(packet: Uint8Array): boolean
    deliver(packets: Uint8Array[]): void
    onPacket: ((packet: Uint8Array) => void) | null
  }
}

declare module '#unkernel/core/worker-serve.ts' {
  import type { DeviceRegistry } from '#unkernel/core/devices.ts'
  import type { ToWorker } from '#unkernel/core/worker-protocol.ts'
  export function serveKernel(
    endpoint: {
      post(msg: unknown, transfer?: Transferable[]): void
      listen(handler: (msg: ToWorker) => void): void
    },
    options: {
      devices: DeviceRegistry
      netTunnel?: import('#unkernel/core/net-tunnel.ts').RemoteTunnel
      spawnCpu?: unknown
      whyNoCpus?: () => unknown
      openUsb?: unknown
    },
  ): void
}

declare module '#unkernel/core/create-kernel.ts' {
  import type { CreateKernelOptions, WorkerKernel } from 'unkernel/web'
  export function createKernelOn(
    platform: Record<string, unknown>,
    opts: CreateKernelOptions & { worker: true },
  ): Promise<WorkerKernel>
}

declare module '#unkernel/web/platform.ts' {
  export function webPlatform(defaultKernel: URL): Record<string, unknown>
}

declare module '#unkernel/web/memory.ts' {
  export function isMobile(): boolean
}

declare module '#unkernel/web/devices.ts' {
  import type { DeviceRegistry } from '#unkernel/core/devices.ts'
  export const webDevices: DeviceRegistry
}

declare module '#unkernel/web/cpu.ts' {
  export const spawnWebCpu: unknown
  export function webCpuBlock(): unknown
}

declare module '#unkernel/web/usb.ts' {
  export const openWebUsbByKey: unknown
}

declare module '#easytier-runtime/wasi-clock.ts' {
  export class WasiClock {
    constructor(memory: () => WebAssembly.Memory)
    readonly clockTimeGet: (clockId: number, precision: bigint, resultPointer: number) => number
    readonly pollOneoff: (
      subscriptionsPointer: number,
      eventsPointer: number,
      subscriptionCount: number,
      resultCountPointer: number,
    ) => Promise<number>
    interrupt(): void
    advanceMillis(milliseconds: number): void
    syncWallTime(): void
  }
}

declare module '#easytier-runtime/wasi-preview1.ts' {
  import type { WasiClock } from '#easytier-runtime/wasi-clock.ts'
  export class WasiPreview1 {
    readonly imports: WebAssembly.ModuleImports
    constructor(clock: WasiClock)
    bindMemory(memory: WebAssembly.Memory): void
  }
}

declare module '#easytier-runtime/websocket-host.ts' {
  export interface RuntimeWebSocketEvent {
    data?: string | ArrayBuffer
  }
  export interface RuntimeWebSocket {
    binaryType: string
    readonly bufferedAmount?: number
    send(message: Uint8Array): void
    close(code?: number, reason?: string): void
    addEventListener(
      type: 'open' | 'message' | 'close' | 'error',
      listener: (event: RuntimeWebSocketEvent) => void,
    ): void
    accept?(): void
  }
  export interface WebSocketHostHealth {
    connections: number
    queuedBytes: number
    pendingOperations: number
  }
  export interface EasyTierCoreEvent {
    kind: string
    message: string
  }
  export class WebSocketHost {
    readonly imports: WebAssembly.ModuleImports
    constructor(
      outboundFactory?: (url: string) => RuntimeWebSocket,
      onEvent?: (event: EasyTierCoreEvent) => void,
    )
    bindMemory(memory: WebAssembly.Memory): void
    setWakeGuest(wakeGuest: () => void): void
    health(): WebSocketHostHealth
    shutdown(reason?: string): void
  }
}
