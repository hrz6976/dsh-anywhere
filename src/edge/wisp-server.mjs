/**
 * Shared Node Wisp server configuration and upgrade handler (`@mercuryworkshop/wisp-js/server`).
 *
 * Used identically by:
 * - local `scripts/serve.mjs` (dev & Playwright E2E)
 * - Cloudflare Container `container/wisp/server.mjs` (production)
 *
 * Enforces TCP-only, blocks loopback/private IPs and SMTP ports via wisp-js's built-in options,
 * checks browser `Origin`, and honors the `WISP_DISABLED=1` kill switch.
 */
import { logging, server as wisp } from '@mercuryworkshop/wisp-js/server'
import pkg from '../../package.json' with { type: 'json' }

const DEFAULT_ALLOWED_ORIGINS = pkg.config.allowedOrigins ?? []
const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/

function getAllowedOrigins() {
  const raw = process.env.ALLOWED_ORIGINS
  if (typeof raw === 'string' && raw.trim() !== '') {
    return raw.split(',').map(s => s.trim()).filter(Boolean)
  }
  return DEFAULT_ALLOWED_ORIGINS
}

let configured = false

export function configureWispOptions() {
  if (configured) return
  configured = true
  logging.set_level(logging.WARN)
  Object.assign(wisp.options, {
    dns_method: 'lookup',
    allow_private_ips: false,
    allow_loopback_ips: false,
    allow_udp_streams: false,
    allow_tcp_streams: true,
    port_blacklist: [25, 465, 587],
    stream_limit_per_host: 64,
    stream_limit_total: 256,
    wisp_version: 1,
  })
}

export function isAllowedWispOrigin(req, url) {
  const origin = req.headers.origin
  if (!origin) return false
  if (origin === url.origin) return true
  if (getAllowedOrigins().includes(origin) || LOCAL_ORIGIN.test(origin)) return true
  return false
}

function rejectUpgrade(socket, status, message) {
  socket.write(
    `HTTP/1.1 ${String(status)} ${message}\r\n`
    + 'Content-Type: text/plain; charset=utf-8\r\n'
    + `Content-Length: ${String(Buffer.byteLength(message))}\r\n`
    + 'Connection: close\r\n\r\n'
    + message,
  )
  socket.destroy()
}

/**
 * Handle an HTTP `upgrade` request for `/_relay/wisp` or `/_relay/wisp/`.
 * Returns `true` if handled (accepted or rejected), `false` if the path does not match.
 */
export function handleWispUpgrade(req, socket, head, opts = {}) {
  const hostHeader = req.headers.host ?? '127.0.0.1'
  const url = new URL(req.url ?? '/', `http://${hostHeader}`)
  const matchPrefix = opts.pathPrefix ?? '/_relay/wisp'
  if (url.pathname !== matchPrefix && url.pathname !== `${matchPrefix}/`) {
    return false
  }

  if (process.env.WISP_DISABLED === '1') {
    rejectUpgrade(socket, 503, 'Wisp proxy disabled')
    return true
  }

  if (!opts.skipOriginCheck && !isAllowedWispOrigin(req, url)) {
    rejectUpgrade(socket, 403, 'Origin not allowed')
    return true
  }

  configureWispOptions()
  // wisp-js selects Wisp ServerConnection only when `req.url` ends with `/`.
  if (!req.url || !req.url.endsWith('/')) {
    req.url = `${url.pathname.replace(/\/+$/, '')}/`
  }
  wisp.routeRequest(req, socket, head)
  return true
}
