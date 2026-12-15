import type {
  GuestEasyTierPortMessage,
  GuestNetBackendMessage,
  GuestTailscalePortMessage,
} from './guest-network.ts'
import type { NetworkBackendKind } from '../../shared/protocol.ts'
import type { TailscaleWorkerClient } from '../tailscale/client.ts'
import type { EasyTierWorkerClient } from '../easytier/client.ts'
import { getEffectiveWispUrl, getHostPreferences } from '../preferences.ts'

let vmTailscale: TailscaleWorkerClient | null = null
let vmEasyTier: EasyTierWorkerClient | null = null
const workers = new Set<Worker>()

export function vmTailscaleClient() { return vmTailscale }

export function attachGuestNetwork(worker: Worker) {
  workers.add(worker)
  if (vmTailscale) void sendTailscalePort(worker)
  if (vmEasyTier) void sendEasyTierPort(worker)
  sendNetwork(worker, getHostPreferences().networkBackend)
  return () => { workers.delete(worker) }
}

/**
 * Share the Tailscale node with the VM. The kernel worker routes tailnet traffic to it; everything
 * else follows the Settings-selected backend. Attaching never restarts the VM: a running kernel
 * worker receives a fresh port immediately.
 */
export function setVmTailscaleClient(client: TailscaleWorkerClient | null): void {
  vmTailscale = client
  for (const worker of workers) void sendTailscalePort(worker)
}

async function sendTailscalePort(w: Worker): Promise<void> {
  const client = vmTailscale
  const port = client !== null ? await client.createPort().catch(() => null) : null
  if (!workers.has(w) || client !== vmTailscale) { port?.close(); return }
  const msg: GuestTailscalePortMessage = { t: 'dsh-tailscale-port', port }
  w.postMessage(msg, port !== null ? [port] : [])
}

/** Share the EasyTier mesh node with the VM without restarting it. */
export function setVmEasyTierClient(client: EasyTierWorkerClient | null): void {
  vmEasyTier = client
  for (const worker of workers) void sendEasyTierPort(worker)
}

async function sendEasyTierPort(w: Worker): Promise<void> {
  const client = vmEasyTier
  const port = client !== null ? await client.createPort().catch(() => null) : null
  if (!workers.has(w) || client !== vmEasyTier) { port?.close(); return }
  const msg: GuestEasyTierPortMessage = { t: 'dsh-easytier-port', port }
  w.postMessage(msg, port !== null ? [port] : [])
}

/** Point the VM's public egress at Wisp, Tailscale, or EasyTier without restarting it. */
let storedCidr: string | null = null
export function setVmNetworkBackend(backend: NetworkBackendKind, cidr: string | null = storedCidr): void {
  storedCidr = cidr
  for (const worker of workers) sendNetwork(worker, backend)
}

function sendNetwork(worker: Worker, backend: NetworkBackendKind) {
  const msg: GuestNetBackendMessage = { t: 'dsh-net-backend', backend, wispUrl: getEffectiveWispUrl(), cidr: storedCidr }
  worker.postMessage(msg)
}
