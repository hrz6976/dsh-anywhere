import { expect, it, vi } from 'vitest'
import { meshPorts, sharedStart } from '../../src/worker/net/mesh-ports.ts'
import { EasyTierWorkerClient } from '../../src/worker/easytier/client.ts'
import { TailscaleWorkerClient } from '../../src/worker/tailscale/client.ts'

it('isolates the same stream IDs on VM and SSH ports including abort and teardown', () => {
  const ports = meshPorts(() => ({
    tcp: new Map<number, () => void>(),
    udp: new Map<number, () => void>(),
    http: new Map<number, () => void>(),
  }), streams => {
    for (const map of Object.values(streams)) for (const close of map.values()) close()
  })
  const { port1, port2 } = new MessageChannel()
  const a = vi.fn(), b = vi.fn()
  for (const [port, close] of [[port1, a], [port2, b]] as const) {
    ports.attach(port)
    for (const map of Object.values(ports.get(port)!)) map.set(1, close)
  }
  ports.get(port1)!.http.get(1)!()
  ports.get(port1)!.http.delete(1)
  ports.detach(port1)
  ports.detach(port1)
  expect(a).toHaveBeenCalledTimes(3)
  expect(b).not.toHaveBeenCalled()
  expect(ports.get(port1)).toBeUndefined()
  expect(ports.get(port2)!.tcp.get(1)).toBe(b)
  ports.detach(port2)
  expect(b).toHaveBeenCalledTimes(3)
})

it('coalesces concurrent startup and allows a retry after failure', async () => {
  const start = vi.fn(async () => 'running').mockRejectedValueOnce(new Error('offline'))
  const run = sharedStart(start)
  const a = run()
  expect(run()).toBe(a)
  await expect(a).rejects.toThrow('offline')
  expect(await run()).toBe('running')
  expect(start).toHaveBeenCalledTimes(2)
})


it.each([EasyTierWorkerClient, TailscaleWorkerClient])('queues the first datagram until client %# acknowledges the flow', async Client => {
  const { port1, port2 } = new MessageChannel()
  const ops: string[] = []
  port2.onmessage = ({ data }) => { ops.push(data.op) }
  const client = new Client(port1)
  try {
    const udp = client.netDialUdp('10.1.1.1', 53, { onMessage: vi.fn(), onClose: vi.fn() })
    udp.send(new Uint8Array([1]))
    await vi.waitFor(() => expect(ops[0]).toBe('netUdpOpen'))
    expect(ops).toHaveLength(1)
    port2.postMessage({ kind: 'res', id: 1, ok: true })
    await vi.waitFor(() => expect(ops[1]).toBe('netUdpSend'))
    udp.close()
  } finally {
    client.close()
    port2.close()
  }
})
