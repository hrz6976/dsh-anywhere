// Independent HTTPS transport experiment. Only a loopback TLS fixture is contacted.
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:https'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { gzipSync } from 'node:zlib'
import '../prebuilds/wasm_exec.js'
import { createEasyTierNetBackend } from '../src/worker/vm/easytier-net.ts'

const dir = mkdtempSync(join(tmpdir(), 'dsh-mesh-http-'))
const wasm = join(dir, 'probe.wasm')
const cert = join(dir, 'cert.pem')
const key = join(dir, 'key.pem')
let server
try {
  execFileSync('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', wasm,
    'meshprobe_js.go', 'conn_core.go', 'js_dial.go', 'jsutil_js.go'], {
    cwd: new URL('../go/ssh/', import.meta.url), env: { ...process.env, GOOS: 'js', GOARCH: 'wasm' },
  })
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-nodes', '-days', '1', '-keyout', key, '-out', cert, '-subj', '/CN=fixture.test',
    '-addext', 'subjectAltName=DNS:fixture.test,IP:10.42.0.7'], { stdio: 'pipe' })
  const pem = readFileSync(cert, 'utf8')
  const closed = Promise.withResolvers()
  let requests = 0
  server = createServer({ cert: pem, key: readFileSync(key) }, (req, res) => {
    requests++
    assert.equal(req.headers['x-probe'], 'mesh')
    assert.equal(req.method, 'POST')
    if (req.url === '/drop') return req.socket.destroy()
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: first\n\n')
    if (req.url === '/cancel') res.on('close', closed.resolve)
    else setTimeout(() => res.end('data: second\n\n'), 80)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const dials = []
  const backend = createEasyTierNetBackend({
    netDialTcp(host, port, events) {
      dials.push([host, port])
      const s = connect(server.address().port, '127.0.0.1')
      s.on('connect', () => events.onConnect())
      s.on('data', chunk => events.onData(chunk))
      s.on('end', () => events.onEnd())
      s.on('error', () => {})
      s.on('close', () => events.onClose(null))
      return {
        end: () => s.end(),
        write: bytes => s.write(bytes),
        destroy: () => { s.removeAllListeners(); s.on('error', () => {}); s.destroy() },
      }
    },
  })
  const bridge = {
    dial(host, port, events) {
      return backend.connect({ host, port }, {
        ...events, onDrain() {}, onClose: err => events.onClose(err?.message),
      })
    },
  }
  const go = new Go()
  const bytes = readFileSync(wasm)
  const { instance } = await WebAssembly.instantiate(bytes, go.importObject)
  void go.run(instance)
  const chunks = []
  const probe = (url, ca = pem) => globalThis.meshProbe(bridge, url, ca, data => {
    chunks.push(data)
    if (url.endsWith('/cancel')) call.abort()
  })
  await assert.rejects(probe('https://fixture.test/', '').done, /unknown authority/)
  await assert.rejects(probe('https://wrong.test/').done, /not wrong.test/)
  assert.equal(requests, 0)
  await probe('https://10.42.0.7/').done
  assert.deepEqual(chunks, ['data: first\n\n', 'data: second\n\n'])
  assert.deepEqual(dials.at(-1), ['10.42.0.7', 443])
  const call = probe('https://fixture.test/cancel')
  await assert.rejects(call.done, /canceled/)
  await Promise.race([closed.promise, new Promise((_, reject) => setTimeout(() => reject(Error('cancel timeout')), 2000).unref())])
  await assert.rejects(probe('https://fixture.test/drop').done, /EOF|reset/)
  assert.equal(requests, 3)
  console.log('PASS TLS trust, name, IP, headers, streaming, abort and disconnect without replay',
    { gzipBytes: gzipSync(bytes, { level: 9 }).length, memoryBytes: instance.exports.mem.buffer.byteLength })
} finally {
  server?.closeAllConnections()
  server?.close()
  rmSync(dir, { recursive: true, force: true })
}
