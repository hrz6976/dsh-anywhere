/**
 * Build the custom Tailscale Go WASM runtime (`prebuilds/ts-wasm.wasm.gz` +
 * `prebuilds/wasm_exec.js`) from `go/ts-wasm` against `vendor/tailscale`.
 */
import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { buildGoWasm, PREBUILDS_DIR, PROJECT_ROOT } from './go-wasm-build.ts'

const GO_MODULE_DIR = join(PROJECT_ROOT, 'go/ts-wasm')

const tags = execFileSync('go', ['run', './cmd/printtags'], {
  cwd: GO_MODULE_DIR,
  encoding: 'utf8',
}).trim()

buildGoWasm({
  label: 'build-ts-wasm',
  moduleDir: GO_MODULE_DIR,
  outputName: 'ts-wasm',
  tags,
})

// Remove legacy uncompressed wasm if present.
rmSync(join(PREBUILDS_DIR, 'ts-wasm.wasm'), { force: true })
