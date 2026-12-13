/**
 * Live integration tests for the shared Wisp server (`src/edge/wisp-server.mjs` and
 * `container/wisp/server.mjs`) running real Wisp v1 binary WebSocket frames:
 *
 * - `/healthz` health check and `426 Upgrade Required` on plain HTTP.
 * - Wisp v1 handshake (`CONTINUE` on stream 0 with positive initial credit).
 * - Built-in SSRF blocking: loopback (`127.0.0.1`), private (`10.0.0.1`), link-local (`169.254.169.254`).
 * - Built-in SMTP port blocking (`25`, `465`, `587`).
 * - TCP-only enforcement (`allow_udp_streams: false` rejects Wisp UDP `CONNECT`).
 * - Edge `handleWispUpgrade` Origin allowlist (`403`) and `WISP_DISABLED=1` kill switch (`503`).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { createServer as createTcpServer, type Server as TcpServer } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pkg from '../../package.json' with { type: 'json' }
import { handleWispUpgrade } from '../../src/edge/wisp-server.mjs'

const APP_ORIGIN = pkg.config.allowedOrigins[0]!

const PACKET_CONNECT = 0x01
const PACKET_CONTINUE = 0x03
const PACKET_CLOSE = 0x04
const STREAM_TCP = 0x01
const STREAM_UDP = 0x02

function encodeConnect(streamId: number, streamType: number, host: string, port: number): Uint8Array<ArrayBuffer> {
  const hostBytes = new TextEncoder().encode(host)
  const buf = new Uint8Array(new ArrayBuffer(5 + 3 + hostBytes.byteLength))
  const dv = new DataView(buf.buffer)
  buf[0] = PACKET_CONNECT
  dv.setUint32(1, streamId, true)
  buf[5] = streamType
  dv.setUint16(6, port, true)
  buf.set(hostBytes, 8)
  return buf
}

function decodePacket(data: ArrayBuffer | Uint8Array): { type: number; streamId: number; payload: Uint8Array } {
  const u8 = data instanceof Uint8Array ? data : new Uint8Array(data)
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength)
  return {
    type: u8[0]!,
    streamId: dv.getUint32(1, true),
    payload: u8.subarray(5),
  }
}

async function openWispSocket(url: string): Promise<{
  ws: WebSocket
  nextPacket: (timeoutMs?: number) => Promise<{ type: number; streamId: number; payload: Uint8Array }>
}> {
  const queue: Array<{ type: number; streamId: number; payload: Uint8Array }> = []
  let waiter: ((pkt: { type: number; streamId: number; payload: Uint8Array }) => void) | null = null
  const ws = new WebSocket(url)
  ws.binaryType = 'arraybuffer'
  ws.addEventListener('message', (ev) => {
    const pkt = decodePacket(ev.data as ArrayBuffer)
    if (waiter !== null) {
      const resolve = waiter
      waiter = null
      resolve(pkt)
    } else {
      queue.push(pkt)
    }
  })
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true })
    ws.addEventListener('error', () => reject(new Error(`WebSocket failed to open: ${url}`)), { once: true })
  })
  const nextPacket = (timeoutMs = 5000) => {
    const queued = queue.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    return new Promise<{ type: number; streamId: number; payload: Uint8Array }>((resolve, reject) => {
      const timer = setTimeout(() => { waiter = null; reject(new Error('timed out waiting for Wisp packet')) }, timeoutMs)
      waiter = (pkt) => { clearTimeout(timer); resolve(pkt) }
    })
  }
  return { ws, nextPacket }
}

describe('Wisp container server (`container/wisp/server.mjs`)', () => {
  let proc: ChildProcess
  let port = 0
  let localProbeServer: TcpServer
  let localProbePort = 0
  let localProbeHits = 0

  beforeAll(async () => {
    // Start a local loopback TCP listener to prove Wisp never connects to 127.0.0.1.
    localProbeServer = createTcpServer((sock) => {
      localProbeHits += 1
      sock.end('SECRET_LOCAL_DATA')
    })
    await new Promise<void>(resolve => localProbeServer.listen(0, '127.0.0.1', resolve))
    localProbePort = (localProbeServer.address() as { port: number }).port

    // Pick a free port for container/wisp/server.mjs
    const probe = createServer()
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
    port = (probe.address() as { port: number }).port
    await new Promise<void>(resolve => probe.close(() => resolve()))

    proc = spawn(process.execPath, ['container/wisp/server.mjs'], {
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    // Wait for /healthz
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${String(port)}/healthz`)
        if (res.ok) break
      } catch {
        // retry
      }
      await new Promise(r => setTimeout(r, 100))
    }
  })

  afterAll(async () => {
    proc?.kill('SIGTERM')
    await new Promise<void>(resolve => localProbeServer.close(() => resolve()))
  })

  it('answers /healthz with 200 and non-upgrade requests with 426', async () => {
    const health = await fetch(`http://127.0.0.1:${String(port)}/healthz`)
    expect(health.status).toBe(200)
    expect((await health.text()).trim()).toBe('ok')

    const plain = await fetch(`http://127.0.0.1:${String(port)}/_relay/wisp/`)
    expect(plain.status).toBe(426)
  })

  it('completes Wisp v1 handshake and blocks loopback, private IPs, SMTP ports, and UDP', async () => {
    const { ws, nextPacket } = await openWispSocket(`ws://127.0.0.1:${String(port)}/_relay/wisp/`)
    try {
      // Initial CONTINUE packet on stream 0
      const hello = await nextPacket()
      expect(hello.type).toBe(PACKET_CONTINUE)
      expect(hello.streamId).toBe(0)
      const credit = new DataView(hello.payload.buffer, hello.payload.byteOffset, hello.payload.byteLength).getUint32(0, true)
      expect(credit).toBeGreaterThan(0)

      // 1. Loopback SSRF (127.0.0.1:<localProbePort>) must be closed immediately without hitting listener
      ws.send(encodeConnect(1, STREAM_TCP, '127.0.0.1', localProbePort))
      const c1 = await nextPacket()
      expect(c1.type).toBe(PACKET_CLOSE)
      expect(c1.streamId).toBe(1)
      expect(localProbeHits).toBe(0)

      // 2. Link-local metadata IP (169.254.169.254:80) must be blocked
      ws.send(encodeConnect(2, STREAM_TCP, '169.254.169.254', 80))
      const c2 = await nextPacket()
      expect(c2.type).toBe(PACKET_CLOSE)
      expect(c2.streamId).toBe(2)

      // 3. RFC1918 private IP (10.0.0.1:80) must be blocked
      ws.send(encodeConnect(3, STREAM_TCP, '10.0.0.1', 80))
      const c3 = await nextPacket()
      expect(c3.type).toBe(PACKET_CLOSE)
      expect(c3.streamId).toBe(3)

      // 4. SMTP port 25 must be blocked
      ws.send(encodeConnect(4, STREAM_TCP, '1.1.1.1', 25))
      const c4 = await nextPacket()
      expect(c4.type).toBe(PACKET_CLOSE)
      expect(c4.streamId).toBe(4)

      // 5. UDP stream must be rejected (TCP-only policy)
      ws.send(encodeConnect(5, STREAM_UDP, '1.1.1.1', 53))
      const c5 = await nextPacket()
      expect(c5.type).toBe(PACKET_CLOSE)
      expect(c5.streamId).toBe(5)
    } finally {
      ws.close()
    }
  })
})

describe('Shared edge upgrade handler (`src/edge/wisp-server.mjs`)', () => {
  let srv: Server
  let port = 0

  beforeAll(async () => {
    srv = createServer((_req, res) => { res.writeHead(404); res.end() })
    srv.on('upgrade', (req, socket, head) => {
      if (!handleWispUpgrade(req, socket, head)) socket.destroy()
    })
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
    port = (srv.address() as { port: number }).port
  })

  afterAll(async () => {
    delete process.env.WISP_DISABLED
    await new Promise<void>(resolve => srv.close(() => resolve()))
  })

  async function rawUpgradeStatus(origin?: string): Promise<number> {
    const net = await import('node:net')
    return await new Promise<number>((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        const lines = [
          'GET /_relay/wisp/ HTTP/1.1',
          `Host: 127.0.0.1:${String(port)}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          ...(origin ? [`Origin: ${origin}`] : []),
          '',
          '',
        ]
        sock.write(lines.join('\r\n'))
      })
      let buf = ''
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        const m = /^HTTP\/1\.1 (\d{3})/.exec(buf)
        if (m) {
          sock.destroy()
          resolve(Number(m[1]))
        }
      })
      sock.on('error', reject)
    })
  }

  it('enforces Origin allowlist and WISP_DISABLED=1 kill switch', async () => {
    expect(await rawUpgradeStatus('https://evil.example')).toBe(403)
    expect(await rawUpgradeStatus()).toBe(403)
    expect(await rawUpgradeStatus(`http://127.0.0.1:${String(port)}`)).toBe(101)
    expect(await rawUpgradeStatus(APP_ORIGIN)).toBe(101)

    process.env.ALLOWED_ORIGINS = 'https://override.example'
    try {
      expect(await rawUpgradeStatus('https://override.example')).toBe(101)
      expect(await rawUpgradeStatus(APP_ORIGIN)).toBe(403)
    } finally {
      delete process.env.ALLOWED_ORIGINS
    }

    process.env.WISP_DISABLED = '1'
    try {
      expect(await rawUpgradeStatus(`http://127.0.0.1:${String(port)}`)).toBe(503)
    } finally {
      delete process.env.WISP_DISABLED
    }
  })
})
