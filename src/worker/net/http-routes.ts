/** Browser business requests to these exact origins skip the native CORS attempt. */
export const PROXY_ORIGINS: ReadonlySet<string> = new Set([
  'https://platform.deepseek.com',
  'https://harness.deepseek.com',
  'https://api-internal.deepseek.com',
])

/** unkernel's fetchRoutes only intercepts HTTP port 80. HTTPS sockets use normal routing. */
export const DIRECT_HTTP_ROUTES = {
  'registry.npmjs.org': 'https://registry.npmjs.org',
  'pypi.org': 'https://pypi.org',
} as const
