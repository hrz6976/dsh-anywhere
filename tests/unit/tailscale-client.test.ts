import { describe, expect, it } from 'vitest'
import { RemoteSshWorkerClient } from '../../src/worker/remote/client.ts'
import type { RemoteRpcRequest, RemoteWorkerOutbound } from '../../src/worker/remote/protocol.ts'
import { TailscaleWorkerClient } from '../../src/worker/tailscale/client.ts'
import type { TailscaleRpcRequest, TailscaleWorkerOutbound } from '../../src/worker/tailscale/protocol.ts'

function createTailscaleTestPair(
  onReq: (req: TailscaleRpcRequest, reply: (msg: TailscaleWorkerOutbound) => void) => void,
): { client: TailscaleWorkerClient; sendEvent: (evt: TailscaleWorkerOutbound) => void; close: () => void } {
  const { port1, port2 } = new MessageChannel()
  const reply = (msg: TailscaleWorkerOutbound) => { port2.postMessage(msg) }
  port2.addEventListener('message', (ev: MessageEvent<TailscaleRpcRequest>) => {
    onReq(ev.data, reply)
  })
  port2.start()
  const client = new TailscaleWorkerClient(port1)
  return {
    client,
    sendEvent: reply,
    close: () => {
      client.close()
      port2.close()
    },
  }
}

function createRemoteTestPair(
  onReq: (req: RemoteRpcRequest, reply: (msg: RemoteWorkerOutbound) => void) => void,
): { client: RemoteSshWorkerClient; close: () => void } {
  const { port1, port2 } = new MessageChannel()
  const reply = (msg: RemoteWorkerOutbound) => { port2.postMessage(msg) }
  port2.addEventListener('message', (ev: MessageEvent<RemoteRpcRequest>) => {
    onReq(ev.data, reply)
  })
  port2.start()
  const client = new RemoteSshWorkerClient(port1)
  return {
    client,
    close: () => {
      client.close()
      port2.close()
    },
  }
}

describe('TailscaleWorkerClient', () => {
  it('streams HTTP response chunks, headers, and supports AbortSignal', async () => {
    let abortedFetchId: number | null = null
    const { client, close } = createTailscaleTestPair((req, reply) => {
      if (req.op === 'httpFetch') {
        const { fetchId, url } = req.payload as { fetchId: number; url: string }
        reply({ kind: 'res', id: req.id, ok: true, result: { started: true } })
        if (url.includes('stream')) {
          reply({
            kind: 'evt',
            event: 'httpHeaders',
            fetchId,
            headers: { status: 200, statusText: 'OK', url, headers: [['content-type', 'text/plain']] },
          })
          reply({ kind: 'evt', event: 'httpChunk', fetchId, chunk: new TextEncoder().encode('hello ') })
          reply({ kind: 'evt', event: 'httpChunk', fetchId, chunk: new TextEncoder().encode('tailscale') })
          reply({ kind: 'evt', event: 'httpDone', fetchId })
        }
      } else if (req.op === 'httpAbort') {
        abortedFetchId = (req.payload as { fetchId: number }).fetchId
        reply({ kind: 'res', id: req.id, ok: true, result: { aborted: true } })
      }
    })

    try {
      const res = await client.fetch('https://peer.ts.net/stream')
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/plain')
      expect(await res.text()).toBe('hello tailscale')

      const ac = new AbortController()
      const slowPromise = client.fetch('https://peer.ts.net/hang', { signal: ac.signal })
      ac.abort(new Error('cancelled by user'))
      await expect(slowPromise).rejects.toThrow('cancelled by user')
      await new Promise(r => setTimeout(r, 10))
      expect(abortedFetchId).toBe(2)
    } finally {
      close()
    }
  })

  it('bridges raw TCP/UDP dial and DNS lookup events', async () => {
    const { client, close } = createTailscaleTestPair((req, reply) => {
      if (req.op === 'netLookup') {
        reply({ kind: 'res', id: req.id, ok: true, result: ['100.64.0.42'] })
      } else if (req.op === 'netTcpOpen') {
        const { streamId } = req.payload as { streamId: number }
        reply({ kind: 'res', id: req.id, ok: true, result: { opened: true } })
        reply({ kind: 'evt', event: 'tcpConnect', streamId })
        reply({ kind: 'evt', event: 'tcpData', streamId, data: new Uint8Array([1, 2, 3]) })
        reply({ kind: 'evt', event: 'tcpEnd', streamId })
        reply({ kind: 'evt', event: 'tcpClose', streamId, error: null })
      } else if (req.op === 'netUdpOpen') {
        const { flowId } = req.payload as { flowId: number }
        reply({ kind: 'res', id: req.id, ok: true, result: { opened: true } })
        reply({ kind: 'evt', event: 'udpMessage', flowId, data: new Uint8Array([9, 8]) })
      }
    })

    try {
      expect(await client.netLookup('devbox')).toEqual(['100.64.0.42'])

      const tcpEvents: string[] = []
      await new Promise<void>((resolve) => {
        client.netDialTcp('100.64.0.42', 8080, {
          onConnect: () => { tcpEvents.push('connect') },
          onData: (d) => { tcpEvents.push(`data:${d.length}`) },
          onEnd: () => { tcpEvents.push('end') },
          onDrain: () => {},
          onClose: (err) => {
            tcpEvents.push(`close:${err === null ? 'ok' : err.message}`)
            resolve()
          },
        })
      })
      expect(tcpEvents).toEqual(['connect', 'data:3', 'end', 'close:ok'])

      const udpData = await new Promise<Uint8Array>((resolve) => {
        client.netDialUdp('100.64.0.42', 53, {
          onMessage: (d) => { resolve(d) },
          onClose: () => {},
        })
      })
      expect([...udpData]).toEqual([9, 8])
    } finally {
      close()
    }
  })
})

describe('RemoteSshWorkerClient', () => {
  it('adapts ConnectionWebSocket open, send, message, once listeners, and close', async () => {
    const sent: string[] = []
    let closeReceived = false
    const { client, close } = createRemoteTestPair((req, reply) => {
      if (req.op === 'wsOpen') {
        const { wsId } = req.payload as { wsId: number }
        reply({ kind: 'res', id: req.id, ok: true, result: { opened: true } })
        reply({ kind: 'evt', event: 'wsOpen', wsId })
      } else if (req.op === 'wsSend') {
        const { wsId, data } = req.payload as { wsId: number; data: string }
        sent.push(data)
        reply({ kind: 'res', id: req.id, ok: true, result: { sent: true } })
        reply({ kind: 'evt', event: 'wsMessage', wsId, data: `echo:${data}`, isBinary: false })
      } else if (req.op === 'wsClose') {
        const { wsId, code, reason } = req.payload as { wsId: number; code?: number; reason?: string }
        closeReceived = true
        reply({ kind: 'res', id: req.id, ok: true, result: { closed: true } })
        reply({ kind: 'evt', event: 'wsClose', wsId, code: code ?? 1000, reason: reason ?? '' })
      }
    })

    try {
      const ws = client.createWebSocket(1, '/api/remote.mux')
      expect(ws.readyState).toBe(0)

      await new Promise<void>((resolve) => {
        ws.addEventListener('open', () => { resolve() }, { once: true })
      })
      expect(ws.readyState).toBe(1)

      const received: unknown[] = []
      const doneMsg = new Promise<void>((resolve) => {
        ws.addEventListener('message', (ev) => {
          received.push(ev.data)
          if (received.length === 1) resolve()
        })
      })
      ws.send('{"type":"open"}')
      await doneMsg
      expect(sent).toEqual(['{"type":"open"}'])
      expect(received).toEqual(['echo:{"type":"open"}'])

      const closed = new Promise<{ code?: number; reason?: string }>((resolve) => {
        ws.addEventListener('close', (ev) => { resolve(ev) }, { once: true })
      })
      ws.close(1000, 'bye')
      const ev = await closed
      expect(closeReceived).toBe(true)
      expect(ws.readyState).toBe(3)
      expect(ev.code).toBe(1000)
    } finally {
      close()
    }
  })
})
