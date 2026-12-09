// Re-link large immutable prebuilds and npm WASM payloads into `dist/` after downloading
// the trimmed CI artifact, avoiding ~220 MB of redundant artifact upload/download per job.
import { existsSync, linkSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(import.meta.dirname, '..')
const dist = join(root, 'dist')
const prebuilds = join(root, 'prebuilds')

function ensureLink(src, key) {
  const dest = join(dist, key)
  if (!existsSync(dest)) linkSync(src, dest)
}

const manifest = JSON.parse(readFileSync(join(dist, 'vm/distro-manifest.json'), 'utf8'))
const packages = JSON.parse(readFileSync(join(dist, manifest.index), 'utf8'))

ensureLink(join(prebuilds, 'alpine-core.erofs'), manifest.core)
ensureLink(join(prebuilds, 'libreoffice.tar.gz'), manifest.libreoffice.archive)
ensureLink(join(prebuilds, 'tailscale.wasm.gz'), manifest.tailscale.wasm)
ensureLink(join(prebuilds, 'easytier.wasm.gz'), manifest.easytier.wasm)
ensureLink(join(prebuilds, 'ssh.wasm.gz'), manifest.ssh.wasm)
for (const [name, entry] of Object.entries(packages)) {
  ensureLink(join(prebuilds, `${name}.tar.gz`), entry.url)
}
ensureLink(fileURLToPath(import.meta.resolve('@ffmpeg/core')), manifest.ffmpeg.coreJs)
ensureLink(fileURLToPath(import.meta.resolve('@ffmpeg/core/wasm')), manifest.ffmpeg.wasm)
ensureLink(fileURLToPath(import.meta.resolve('onnxruntime-web/ort-wasm-simd-threaded.jspi.wasm')), manifest.onnx.wasm)
