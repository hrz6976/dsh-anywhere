import { connect } from 'node:net'

let active = 0

// Called after the gateway validates the CloudFront origin secret.
// Native EasyTier clients omit Origin. Browsers share the Wisp origin list.
export function upgradeEasyTier(req, socket, head, isAllowedOrigin) {
  const key = req.headers['sec-websocket-key']
  if (req.headers.origin !== undefined && !isAllowedOrigin(req)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    return
  }
  if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket'
    || req.headers['sec-websocket-version'] !== '13' || !/^[\w+/]{22}==$/.test(key)) {
    socket.destroy()
    return
  }
  if (active >= 64) {
    socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
    return
  }

  // Rebuild only the handshake. Never forward the gateway secret or cookies.
  const relay = connect(11011, '127.0.0.1')
  active++
  socket.once('close', () => { active--; relay.destroy() })
  relay.once('close', () => socket.destroy())
  socket.on('error', () => socket.destroy())
  relay.on('error', () => relay.destroy())
  socket.setTimeout(90_000, () => socket.destroy())
  relay.write([
    'GET / HTTP/1.1',
    'Host: 127.0.0.1:11011',
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    `Sec-WebSocket-Key: ${key}`,
    '', '',
  ].join('\r\n'))
  if (head.length) relay.write(head)
  socket.pipe(relay).pipe(socket)
}
