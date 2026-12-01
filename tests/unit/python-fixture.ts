import { createServer } from 'node:http'
import { createReadStream, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { DistroManifest, ToolPackages } from '../../src/shared/protocol.ts'

export const dist = resolve(import.meta.dirname, '../../dist')
const boot: DistroManifest = JSON.parse(readFileSync(resolve(dist, 'vm/distro-manifest.json'), 'utf8'))

const packages: ToolPackages = JSON.parse(readFileSync(resolve(dist, 'dsh-browser', boot.index), 'utf8'))
export const manifest = { ...boot, packages }

export async function servePythonPackages() {
  const requests: string[] = []
  const server = createServer((req, res) => {
    const pack = Object.values(manifest.packages).find(p => '/' + p.url === req.url)
    if (!pack) { res.writeHead(404).end(); return }
    requests.push(pack.url)
    res.writeHead(200, { 'content-length': pack.bytes })
    createReadStream(resolve(dist, pack.url)).pipe(res)
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const port = (server.address() as AddressInfo).port
  return {
    requests,
    url: (file: string) => `http://127.0.0.1:${port}/${file}`,
    close: () => new Promise<void>(done => server.close(() => done())),
  }
}
