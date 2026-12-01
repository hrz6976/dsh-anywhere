// .assetsignore lists the immutable R2 keys in this exact build. The same files
// are available to the local preview, and excluded from Workers Static Assets.
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'

const types = {
  wasm: 'application/wasm', js: 'text/javascript', cjs: 'text/javascript',
  json: 'application/json', gz: 'application/gzip',
}
const local = process.argv.includes('--local')
const keys = readFileSync('dist/.assetsignore', 'utf8').trim().split('\n')
for (const key of keys) {
  const file = 'dist/' + key
  if (!local) {
    const size = statSync(file).size
    // A unique probe URL keeps cached 404 responses away from the release URL.
    const probe = new URL(key, 'https://cdn.dsh.1919114.xyz')
    probe.searchParams.set('check', String(Date.now()))
    const response = await fetch(probe, { method: 'HEAD', headers: { 'accept-encoding': 'identity' } })
    if (response.ok && response.headers.get('content-length') === String(size)) continue
    if (!response.ok && response.status !== 404) throw new Error(`Checking ${key}: HTTP ${response.status}`)
  }
  execFileSync('wrangler', ['r2', 'object', 'put', 'dsh-browser-distros/' + key,
    '--file', file, '--content-type', types[key.split('.').at(-1)] ?? 'application/octet-stream',
    '--cache-control', 'public, max-age=31536000, immutable', local ? '--local' : '--remote'], { stdio: 'inherit' })
}
