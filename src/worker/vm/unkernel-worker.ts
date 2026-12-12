/**
 * Dedicated `unkernel` Linux VM worker entry for `dsh-browser`
 * (`dist/dsh-browser/unkernel-worker.js`).
 *
 * Mirrors `vendor/unkernel/js/web/web-worker-entry.ts` and adds the `dsh-routed` NetBackend: a
 * Settings-selected public egress (Wisp, or a Tailscale / EasyTier exit node) plus both mesh nodes as overlays.
 * `dsh-host` may send `dsh-tailscale-port` / `dsh-net-backend` messages at any time (before or after
 * boot) to attach or detach Tailscale and to switch egress without restarting the VM. `fetchRoutes`
 * keeps plain-HTTP registry mirrors working.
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
import { EasyTierWorkerClient } from '../easytier/client.ts'
import { ipv4InCidr } from '../easytier/protocol.ts'
import { isTailnetHost, isTailscaleIp } from '../net/address.ts'
import { routedBackend, unreachableBackend, type Overlay } from '../net/routed-backend.ts'
import { createTailscaleNetBackend } from './tailscale-net.ts'
import { createEasyTierNetBackend } from './easytier-net.ts'

export type VmNetworkBackend = 'wisp' | 'tailscale' | 'easytier'

export interface UnkernelTailscalePortMessage {
  readonly t: 'dsh-tailscale-port'
  readonly port: MessagePort | null
}

export interface UnkernelEasyTierPortMessage {
  readonly t: 'dsh-easytier-port'
  readonly port: MessagePort | null
}

export interface UnkernelNetBackendMessage {
  readonly t: 'dsh-net-backend'
  readonly wispUrl: string
  readonly cidr: string | null
  readonly backend: VmNetworkBackend
}

interface DshRoutedSpec {
  readonly kind: 'dsh-routed'
  readonly wispServers: readonly string[]
  readonly backend: VmNetworkBackend
  readonly routes?: Record<string, string>
}

let tailscale: { client: TailscaleWorkerClient; backend: NetBackend } | null = null
let easytier: { client: EasyTierWorkerClient; backend: NetBackend } | null = null
let egressKind: VmNetworkBackend = 'wisp'
let wispServers: readonly string[] = []
let wisp: NetBackend | null = null
let savedCidr: string | null = null

function setTailscalePort(port: MessagePort | null): void {
  tailscale?.backend.close?.()
  if (port === null) {
    tailscale = null
    return
  }
  const client = new TailscaleWorkerClient(port)
  tailscale = { client, backend: createTailscaleNetBackend(client) }
}

function setEasyTierPort(port: MessagePort | null): void {
  easytier?.backend.close?.()
  if (port === null) {
    easytier = null
    return
  }
  const client = new EasyTierWorkerClient(port)
  easytier = { client, backend: createEasyTierNetBackend(client) }
}

function wispEgress(): NetBackend {
  if (wisp === null) wisp = wispServers.length > 0 ? wispBackend([...wispServers]) : null
  return wisp ?? unreachableBackend('No Wisp proxy is configured (Settings → DSH Anywhere → Internet egress)')
}

function egress(): NetBackend {
  if (egressKind === 'tailscale') {
    const status = tailscale?.client.status
    if (status?.ipnState === 'Running' && Boolean(status.config.exitNodeId) && tailscale) return tailscale.backend
    return unreachableBackend('Tailscale exit node unavailable')
  }
  if (egressKind === 'easytier') {
    const status = easytier?.client.status
    if (status?.running && (status.config.exitNodes?.length ?? 0) > 0 && easytier) return easytier.backend
    return unreachableBackend('EasyTier exit node unavailable')
  }
  return wispEgress()
}

const tailscaleOverlay: Overlay = {
  backend: () => tailscale?.client.status?.ipnState === 'Running' ? tailscale.backend : null,
  ownsName: name => isTailnetHost(name, tailscale?.client.status?.netMap ?? null),
  ownsAddress: isTailscaleIp,
}

const easytierOverlay: Overlay = {
  backend: () => easytier?.client.status?.running ? easytier.backend : null,
  ownsName: () => false,
  ownsAddress: (address) => {
    const status = easytier?.client.status
    const cidr = status ? status.config.ipv4 || status.ipv4 : savedCidr
    return cidr !== null && ipv4InCidr(address, cidr)
  },
}

function isTailscalePortMessage(data: unknown): data is UnkernelTailscalePortMessage {
  return data !== null && typeof data === 'object'
    && (data as Partial<UnkernelTailscalePortMessage>).t === 'dsh-tailscale-port'
}

function isEasyTierPortMessage(data: unknown): data is UnkernelEasyTierPortMessage {
  return data !== null && typeof data === 'object'
    && (data as Partial<UnkernelEasyTierPortMessage>).t === 'dsh-easytier-port'
}

function isNetBackendMessage(data: unknown): data is UnkernelNetBackendMessage {
  return data !== null && typeof data === 'object'
    && (data as Partial<UnkernelNetBackendMessage>).t === 'dsh-net-backend'
    && ((data as Partial<UnkernelNetBackendMessage>).backend === 'wisp'
      || (data as Partial<UnkernelNetBackendMessage>).backend === 'tailscale'
      || (data as Partial<UnkernelNetBackendMessage>).backend === 'easytier')
}

const dshDevices: DeviceRegistry = extendDevices(webDevices, {
  backends: {
    'dsh-routed': ((spec: DshRoutedSpec, ctx: DeviceContext) => {
      wispServers = spec.wispServers
      egressKind = spec.backend
      wisp = null
      const routed = routedBackend({ egress, overlays: [tailscaleOverlay, easytierOverlay] })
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
      if (isEasyTierPortMessage(e.data)) {
        setEasyTierPort(e.data.port)
        return
      }
      if (isNetBackendMessage(e.data)) {
        const { backend, wispUrl, cidr } = e.data
        savedCidr = cidr
        if (egressKind !== backend || wispServers[0] !== wispUrl) {
          wisp?.close?.()
          wisp = null
          wispServers = wispUrl ? [wispUrl] : []
          egressKind = backend
        }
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
