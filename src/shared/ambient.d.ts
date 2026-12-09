declare module 'core-js/actual/*' {}
declare module '../../prebuilds/wasm_exec.js' {}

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
      spawnCpu?: unknown
      whyNoCpus?: () => unknown
      openUsb?: unknown
    },
  ): void
}

declare module '#unkernel/core/instance.ts' {
  import type { CreateKernelOptions, WorkerKernel } from 'unkernel/web'
  export function createKernelOn(
    platform: Record<string, unknown>,
    opts: CreateKernelOptions & { worker: true },
  ): Promise<WorkerKernel>
}

declare module '#unkernel/web/platform.ts' {
  export function webPlatform(defaultKernel: URL): Record<string, unknown>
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
