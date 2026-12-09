/**
 * Dedicated `unkernel` Linux VM worker entry for `dsh-browser`
 * (`dist/dsh-browser/unkernel-worker.js`).
 *
 * Mirrors `vendor/unkernel/js/web/web-worker-entry.ts` and adds the `dsh-routed` NetBackend: Wisp as
 * the public egress plus the shared Tailscale node as an overlay. `dsh-host` may send a
 * `dsh-tailscale-port` message at any time (before or after boot) to attach, replace, or detach
 * Tailscale without restarting the VM. `fetchRoutes` keeps plain-HTTP registry mirrors working.
 */
import { extendDevices, type DeviceContext, type DeviceRegistry } from '#unkernel/core/devices.ts'
import { fetchRoutes } from '#unkernel/core/net-fetch.ts'
import { wispBackend } from '#unkernel/core/net-wisp.ts'
import { serveKernel } from '#unkernel/core/worker-serve.ts'
import type { ToWorker } from '#unkernel/core/worker-protocol.ts'
import { spawnWebCpu, webCpuBlock } from '#unkernel/web/cpu.ts'
import { webDevices } from '#unkernel/web/devices.ts'
import { openWebUsbByKey } from '#unkernel/web/usb.ts'
import type { NetBackend } from 'unkernel/web'
import { TailscaleWorkerClient } from '../tailscale/client.ts'
import { isTailscaleIp } from '../tailscale-fetch.ts'
import { routedBackend, unreachableBackend, type Overlay } from '../net/routed-backend.ts'
import { createTailscaleNetBackend } from './tailscale-net.ts'

export interface UnkernelTailscalePortMessage {
  readonly t: 'dsh-tailscale-port'
  readonly port: MessagePort | null
}

interface DshRoutedSpec {
  readonly kind: 'dsh-routed'
  readonly wispServers: readonly string[]
  readonly routes?: Record<string, string>
}

let tailscale: { client: TailscaleWorkerClient; backend: NetBackend } | null = null

function setTailscalePort(port: MessagePort | null): void {
  tailscale?.backend.close?.()
  if (port === null) {
    tailscale = null
    return
  }
  const client = new TailscaleWorkerClient(port)
  tailscale = { client, backend: createTailscaleNetBackend(client) }
}

const tailscaleOverlay: Overlay = {
  backend: () => tailscale?.client.status?.ipnState === 'Running' ? tailscale.backend : null,
  // MagicDNS: single-label peer names and `*.ts.net`.
  ownsName: name => !name.replace(/\.$/, '').includes('.') || /\.ts\.net\.?$/i.test(name),
  ownsAddress: isTailscaleIp,
  isEgress: () => {
    const status = tailscale?.client.status
    return status?.ipnState === 'Running' && Boolean(status.config.exitNodeId)
  },
}

function isTailscalePortMessage(data: unknown): data is UnkernelTailscalePortMessage {
  return data !== null && typeof data === 'object'
    && (data as Partial<UnkernelTailscalePortMessage>).t === 'dsh-tailscale-port'
}

const dshDevices: DeviceRegistry = extendDevices(webDevices, {
  backends: {
    'dsh-routed': ((spec: DshRoutedSpec, ctx: DeviceContext) => {
      const egress = spec.wispServers.length > 0
        ? wispBackend([...spec.wispServers], { log: ctx.log })
        : unreachableBackend('No Wisp proxy is configured (Settings → Network)')
      const routed = routedBackend({ egress, overlays: [tailscaleOverlay] })
      return spec.routes && Object.keys(spec.routes).length > 0
        ? fetchRoutes(routed, spec.routes, { log: ctx.log })
        : routed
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
        setTailscalePort(e.data.port)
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
