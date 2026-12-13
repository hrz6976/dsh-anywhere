// .assetsignore lists the immutable R2 keys in this exact build. The same files
// are available to the local preview, and excluded from Workers Static Assets.
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const cdnOrigin = (process.env.DSH_CDN_ORIGIN || pkg.config.cdnOrigin).replace(/\/+$/, '')
const r2Bucket = process.env.DSH_R2_BUCKET || pkg.config.r2Bucket || 'dsh-browser-distros'

const types = {
  wasm: 'application/wasm', js: 'text/javascript', cjs: 'text/javascript',
  json: 'application/json', gz: 'application/gzip',
}
const keys = readFileSync('dist/.assetsignore', 'utf8').trim().split('\n')
const missing = []
const concurrency = 16
for (let i = 0; i < keys.length; i += concurrency) {
  const batch = keys.slice(i, i + concurrency)
  const results = await Promise.all(batch.map(async (key) => {
    const file = 'dist/' + key
    const size = statSync(file).size
    // A unique probe URL keeps cached 404 responses away from the release URL.
    const probe = new URL(key.replace(/^\/+/, ''), `${cdnOrigin}/`)
    probe.searchParams.set('check', String(Date.now()))
    const response = await fetch(probe, { method: 'HEAD', headers: { 'accept-encoding': 'identity' } })
    if (response.ok && response.headers.get('content-length') === String(size)) return null
    if (!response.ok && response.status !== 404) throw new Error(`Checking ${key}: HTTP ${response.status}`)
    return { key, file }
  }))
  for (const item of results) if (item !== null) missing.push(item)
}
for (const { key, file } of missing) {
  execFileSync('wrangler', ['r2', 'object', 'put', `${r2Bucket}/${key}`,
    '--file', file, '--content-type', types[key.split('.').at(-1)] ?? 'application/octet-stream',
    '--cache-control', 'public, max-age=31536000, immutable', '--remote'], { stdio: 'inherit' })
}
