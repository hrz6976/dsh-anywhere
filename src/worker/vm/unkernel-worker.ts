/**
 * Dedicated `unkernel` Linux VM worker entry for `dsh-browser`
 * (`dist/dsh-browser/unkernel-worker.js`).
 *
 * Mirrors `vendor/unkernel/js/web/web-worker-entry.ts` and adds the `dsh-routed` NetBackend: a
 * Settings-selected public egress (Wisp, or a Tailscale / EasyTier exit node) plus both mesh nodes as overlays.
 * The VM also exchanges IP packets over the EasyTier port. Both meshes and the public
 * egress can change without restarting the VM. `fetchRoutes`
 * keeps plain-HTTP registry mirrors working.
 */
import { extendDevices, type DeviceContext, type DeviceRegistry } from '#unkernel/core/devices.ts'
import { fetchRoutes } from '#unkernel/core/net-fetch.ts'
import { serveKernel } from '#unkernel/core/worker-serve.ts'
import type { ToWorker } from '#unkernel/core/worker-protocol.ts'
import { spawnWebCpu, webCpuBlock } from '#unkernel/web/cpu.ts'
import { webDevices } from '#unkernel/web/devices.ts'
import { openWebUsbByKey } from '#unkernel/web/usb.ts'
import { EasyTierTunnel } from './easytier-tunnel.ts'
import { configureGuestNetwork, guestNetwork } from './guest-network.ts'

interface DshRoutedSpec {
  readonly kind: 'dsh-routed'
  readonly routes?: Record<string, string>
}

const dshDevices: DeviceRegistry = extendDevices(webDevices, {
  backends: {
    'dsh-routed': ((spec: DshRoutedSpec, ctx: DeviceContext) => {
      const routed = guestNetwork()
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

const tunnel = new EasyTierTunnel()

serveKernel(
  {
    post: (msg, transfer) => scope.postMessage(msg, transfer ?? []),
    listen: (handler) => scope.addEventListener('message', (e) => {
      if (configureGuestNetwork(e.data, tunnel.attach)) return
      handler(e.data as ToWorker)
    }),
  },
  {
    devices: dshDevices,
    netTunnel: tunnel,
    spawnCpu: spawnWebCpu,
    whyNoCpus: () => webCpuBlock(),
    openUsb: openWebUsbByKey,
  },
)
