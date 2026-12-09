import { describe, expect, it } from 'vitest'
import { createTailscaleNetBackend } from '../../src/worker/vm/tailscale-net.ts'
import { TailscaleWorkerClient } from '../../src/worker/tailscale/client.ts'
import type { TailscaleRpcRequest, TailscaleWorkerOutbound } from '../../src/worker/tailscale/protocol.ts'

describe('createTailscaleNetBackend', () => {
  it('supports pause/resume flow control, UDP datagrams, and ENOTFOUND mapping', async () => {
    const { port1, port2 } = new MessageChannel()
    let activeStreamId = 0
    port2.addEventListener('message', (ev: MessageEvent<TailscaleRpcRequest>) => {
      const req = ev.data
      const reply = (msg: TailscaleWorkerOutbound) => { port2.postMessage(msg) }
      if (req.op === 'netLookup') {
        const { name } = req.payload as { name: string }
        if (name === 'missing.invalid') {
          reply({ kind: 'res', id: req.id, ok: false, error: 'no such host' })
        } else {
          reply({ kind: 'res', id: req.id, ok: true, result: ['100.64.0.99'] })
        }
      } else if (req.op === 'netTcpOpen') {
        activeStreamId = (req.payload as { streamId: number }).streamId
        reply({ kind: 'res', id: req.id, ok: true, result: { opened: true } })
        reply({ kind: 'evt', event: 'tcpConnect', streamId: activeStreamId })
      } else if (req.op === 'netTcpWrite') {
        reply({ kind: 'res', id: req.id, ok: true, result: { buffered: 0 } })
        reply({ kind: 'evt', event: 'tcpDrain', streamId: activeStreamId, buffered: 0 })
      } else if (req.op === 'netUdpOpen') {
        const { flowId } = req.payload as { flowId: number }
        reply({ kind: 'res', id: req.id, ok: true, result: { opened: true } })
        reply({ kind: 'evt', event: 'udpMessage', flowId, data: new Uint8Array([42, 43]) })
      }
    })
    port2.start()

    const client = new TailscaleWorkerClient(port1)
    const backend = createTailscaleNetBackend(client)

    try {
      expect(await backend.lookup('devbox')).toEqual(['100.64.0.99'])
      await expect(backend.lookup('missing.invalid')).rejects.toMatchObject({ code: 'ENOTFOUND' })

      const received: number[][] = []
      let drained = false
      let ended = false
      let closed = false

      const conn = backend.connect({ host: '100.64.0.99', port: 80 }, {
        onConnect: () => {},
        onData: (d) => { received.push([...d]) },
        onEnd: () => { ended = true },
        onDrain: () => { drained = true },
        onClose: () => { closed = true },
      })

      conn.pause()
      conn.write(new Uint8Array([1, 2, 3, 4]))
      expect(conn.buffered).toBe(4)

      await new Promise(r => setTimeout(r, 15))
      expect(drained).toBe(true)
      expect(conn.buffered).toBe(0)

      // Deliver data/end/close while paused — must buffer until resume().
      port2.postMessage({ kind: 'evt', event: 'tcpData', streamId: activeStreamId, data: new Uint8Array([7, 8]) })
      port2.postMessage({ kind: 'evt', event: 'tcpEnd', streamId: activeStreamId })
      port2.postMessage({ kind: 'evt', event: 'tcpClose', streamId: activeStreamId, error: null })
      await new Promise(r => setTimeout(r, 15))
      expect(received).toEqual([])
      expect(ended).toBe(false)
      expect(closed).toBe(false)

      conn.resume()
      expect(received).toEqual([[7, 8]])
      expect(ended).toBe(true)
      expect(closed).toBe(true)

      const udpBytes = await new Promise<number[]>((resolve) => {
        const sock = backend.udp!({ host: '100.64.0.99', port: 53 }, {
          onMessage: (d) => { sock.close(); resolve([...d]) },
          onClose: () => {},
        })
      })
      expect(udpBytes).toEqual([42, 43])
    } finally {
      backend.close?.()
      port2.close()
    }
  })

  it('rejects cleanly with ENOTFOUND when Tailscale client is null', async () => {
    const backend = createTailscaleNetBackend(null)
    await expect(backend.lookup('example.com')).rejects.toMatchObject({ code: 'ENOTFOUND' })
  })
})
