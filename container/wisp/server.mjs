/**
 * Standalone Wisp WebSocket server for the Cloudflare Container (`wrangler.toml` `[[containers]]`).
 *
 * Reuses the exact same `@mercuryworkshop/wisp-js/server` configuration as local `scripts/serve.mjs`.
 * Origin enforcement and the kill switch run at the Worker edge before forwarding into the Container;
 * the Container still enforces private/loopback IP blocking, TCP-only, SMTP port blocks, and stream caps.
 */
import { createServer } from 'node:http'
import { configureWispOptions, handleWispUpgrade } from '../../src/edge/wisp-server.mjs'

const PORT = Number(process.env.PORT ?? 8080)
const HOST = process.env.HOST ?? '0.0.0.0'

configureWispOptions()

const server = createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('ok\n')
    return
  }
  res.writeHead(426, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('Upgrade Required: Wisp WebSocket endpoint\n')
})

server.on('upgrade', (req, socket, head) => {
  if (handleWispUpgrade(req, socket, head, { pathPrefix: '/_relay/wisp', skipOriginCheck: true })) return
  if (handleWispUpgrade(req, socket, head, { pathPrefix: '/', skipOriginCheck: true })) return
  socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
  socket.destroy()
})

server.listen(PORT, HOST, () => {
  console.log(`dsh-browser wisp container listening on ${HOST}:${String(PORT)}`)
})
