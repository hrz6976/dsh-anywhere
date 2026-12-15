/**
 * Build the EasyTier WASI WASM core (`prebuilds/easytier.wasm.gz`) from
 * `vendor/easytier/easytier-core` targeting `wasm32-wasip1`.
 *
 * Requires Rust 1.95 with the `wasm32-wasip1` target, `protoc`, and `wasm-opt`
 * (from `binaryen`).
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const EASYTIER_DIR = join(PROJECT_ROOT, 'vendor/easytier')
const PREBUILDS_DIR = join(PROJECT_ROOT, 'prebuilds')
const FEATURES = 'wasm-host-tunnel-outbound,aes-gcm,proxy-smoltcp-stack,dhcp-ipv4'

function buildEnv(): NodeJS.ProcessEnv {
  const extraPaths = [
    '/opt/homebrew/opt/rustup/bin',
    `${process.env.HOME ?? ''}/.cargo/bin`,
    '/opt/homebrew/bin',
  ].filter(Boolean)
  const existingPath = process.env.PATH ?? ''
  return {
    ...process.env,
    PATH: [...extraPaths, existingPath].join(':'),
    CARGO_PROFILE_RELEASE_OPT_LEVEL: 'z',
  }
}

mkdirSync(PREBUILDS_DIR, { recursive: true })
const env = buildEnv()

console.log(`[build-easytier-wasm] building easytier-core (wasm32-wasip1, features: ${FEATURES})...`)
execFileSync(
  'cargo',
  [
    'build',
    '-p', 'easytier-core',
    '--release',
    '--locked',
    '--target', 'wasm32-wasip1',
    '--no-default-features',
    '--features', FEATURES,
  ],
  { cwd: EASYTIER_DIR, env, stdio: 'inherit' },
)

const rawWasmPath = join(EASYTIER_DIR, 'target/wasm32-wasip1/release/easytier_core.wasm')
if (!existsSync(rawWasmPath)) {
  throw new Error(`Expected built WASM at ${rawWasmPath}`)
}

const tmpDir = mkdtempSync(join(PREBUILDS_DIR, '.easytier-'))
try {
  const optWasmPath = join(tmpDir, 'easytier_core.opt.wasm')
  console.log('[build-easytier-wasm] running wasm-opt -Oz...')
  execFileSync(
    'wasm-opt',
    [
      rawWasmPath,
      '-Oz',
      '--enable-bulk-memory',
      '--enable-nontrapping-float-to-int',
      '--strip-debug',
      '--strip-producers',
      '-o', optWasmPath,
    ],
    { env, stdio: 'inherit' },
  )

  const rawBytes = readFileSync(rawWasmPath)
  const optBytes = readFileSync(optWasmPath)
  const gzBytes = gzipSync(optBytes, { level: 9 })
  const outGzPath = join(PREBUILDS_DIR, 'easytier.wasm.gz')
  // The existing asset may be hard-linked into a content-addressed build.
  const tmpGzPath = join(tmpDir, 'easytier.wasm.gz')
  writeFileSync(tmpGzPath, gzBytes)
  renameSync(tmpGzPath, outGzPath)
  const sha256 = createHash('sha256').update(gzBytes).digest('hex')

  console.log(
    `[build-easytier-wasm] wrote prebuilds/easytier.wasm.gz: `
    + `${(gzBytes.byteLength / 1048576).toFixed(2)} MiB gzipped `
    + `(wasm-opt: ${(optBytes.byteLength / 1048576).toFixed(2)} MiB, `
    + `raw: ${(rawBytes.byteLength / 1048576).toFixed(2)} MiB, sha256: ${sha256.slice(0, 16)})`,
  )
} finally {
  rmSync(tmpDir, { recursive: true, force: true })
}
