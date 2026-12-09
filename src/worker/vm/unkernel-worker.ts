/**
 * Dedicated `unkernel` Linux VM worker entry for `dsh-browser`
 * (`dist/dsh-browser/unkernel-worker.js`).
 *
 * Mirrors `vendor/unkernel/js/web/web-worker-entry.ts` and adds a zero-patch
 * `tailscale-port` NetBackend extension wired to a transferred `MessagePort`
 * from the shared Dedicated Tailscale Worker, wrapped with `fetchRoutes` so
 * CORS-enabled registries (`registry.npmjs.org`, `pypi.org`) remain reachable
 * even when no Tailscale Exit Node is selected.
 */
import { extendDevices, type DeviceContext, type DeviceRegistry } from '#unkernel/core/devices.ts'
import { fetchRoutes } from '#unkernel/core/net-fetch.ts'
import { serveKernel } from '#unkernel/core/worker-serve.ts'
import type { ToWorker } from '#unkernel/core/worker-protocol.ts'
import { spawnWebCpu, webCpuBlock } from '#unkernel/web/cpu.ts'
import { webDevices } from '#unkernel/web/devices.ts'
import { openWebUsbByKey } from '#unkernel/web/usb.ts'
import { TailscaleWorkerClient } from '../tailscale/client.ts'
import { createTailscaleNetBackend } from './tailscale-net.ts'

export interface UnkernelTailscalePortMessage {
  readonly t: 'dsh-tailscale-port'
  readonly port: MessagePort | null
}

let tailscalePort: MessagePort | null = null

function isTailscalePortMessage(data: unknown): data is UnkernelTailscalePortMessage {
  return data !== null && typeof data === 'object'
    && (data as Partial<UnkernelTailscalePortMessage>).t === 'dsh-tailscale-port'
}

const dshDevices: DeviceRegistry = extendDevices(webDevices, {
  backends: {
    'tailscale-port': ((spec: { kind: string; routes?: Record<string, string> }, ctx: DeviceContext) => {
      const client = tailscalePort !== null ? new TailscaleWorkerClient(tailscalePort) : null
      tailscalePort = null
      const inner = createTailscaleNetBackend(client)
      return spec.routes && Object.keys(spec.routes).length > 0
        ? fetchRoutes(inner, spec.routes, { log: ctx.log })
        : inner
    }) as DeviceRegistry['backends'][string],
  },
})

const scope = globalThis as unknown as {
  postMessage(msg: unknown, transfer: Transferable[]): void
  addEventListener(type: 'message', fn: (e: MessageEvent<unknown>) => void): void
}

serveKernel(
  {
    post: (msg, transfer) => scope.postMessage(msg, transfer ?? []),
    listen: (handler) => scope.addEventListener('message', (e) => {
      if (isTailscalePortMessage(e.data)) {
        tailscalePort = e.data.port
        return
      }
      handler(e.data as ToWorker)
    }),
  },
  {
    devices: dshDevices,
    spawnCpu: spawnWebCpu,
    whyNoCpus: () => webCpuBlock(),
    openUsb: openWebUsbByKey,
  },
)
