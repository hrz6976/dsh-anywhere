import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { resolve } from 'node:path'
// @ts-expect-error untyped wisp-js server entrypoint used for test-only loopback Wisp
import { logging, server as wisp } from '@mercuryworkshop/wisp-js/server'

interface MockRemoteHostInfo {
  readonly sshPort: number
  readonly fingerprint: string
  readonly keyType: string
}

export async function startMockRemoteHost(): Promise<{ info: MockRemoteHostInfo; close: () => void }> {
  const cwd = resolve(process.cwd(), 'go/remote-core')
  const proc: ChildProcess = spawn('go', ['run', './cmd/mock-remote-host'], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let stderr = ''
  proc.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })

  const info = await new Promise<MockRemoteHostInfo>((resolveInfo, rejectInfo) => {
    let stdout = ''
    const timer = setTimeout(() => {
      proc.stdin?.end()
      rejectInfo(new Error(`Timed out starting mock-remote-host. stderr: ${stderr}`))
    }, 30_000)

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      const nl = stdout.indexOf('\n')
      if (nl >= 0) {
        clearTimeout(timer)
        try {
          resolveInfo(JSON.parse(stdout.slice(0, nl)) as MockRemoteHostInfo)
        } catch (err) {
          proc.stdin?.end()
          rejectInfo(err)
        }
      }
    })
    proc.on('exit', (code) => {
      clearTimeout(timer)
      rejectInfo(new Error(`mock-remote-host exited early (${String(code)}). stderr: ${stderr}`))
    })
  })

  return {
    info,
    close: () => { proc.stdin?.end() },
  }
}

export async function startLoopbackWispServer(testHostname?: string): Promise<{ url: string; readonly connections: number; close: () => Promise<void> }> {
  logging.set_level(logging.ERROR)
  Object.assign(wisp.options, {
    allow_private_ips: true,
    allow_loopback_ips: true,
    allow_udp_streams: false,
    allow_tcp_streams: true,
    dns_method: testHostname ? (name: string) => {
      if (name !== testHostname) throw Error('Unexpected test destination ' + name)
      return '127.0.0.1'
    } : 'lookup',
    wisp_version: 1,
  })
  const srv: Server = createServer((_req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain' })
    res.end('Upgrade Required')
  })
  let connections = 0
  srv.on('upgrade', (req, socket, head) => {
    connections++
    if (!req.url?.endsWith('/')) req.url = `${(req.url ?? '/').replace(/\/+$/, '')}/`
    wisp.routeRequest(req, socket, head)
  })
  await new Promise<void>((resolveListen) => { srv.listen(0, '127.0.0.1', () => { resolveListen() }) })
  const addr = srv.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    get connections() { return connections },
    url: `ws://127.0.0.1:${String(port)}/`,
    close: () => new Promise<void>((resolveClose) => {
      srv.closeAllConnections()
      srv.close(() => { resolveClose() })
    }),
  }
}
