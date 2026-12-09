/**
 * Build the custom Tailscale Go WASM runtime (`prebuilds/tailscale.wasm.gz` +
 * `prebuilds/wasm_exec.js`) from `go/tailscale` against `vendor/tailscale`.
 */
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { buildGoWasm, PROJECT_ROOT } from './go-wasm-build.ts'

const GO_MODULE_DIR = join(PROJECT_ROOT, 'go/tailscale')

const tags = execFileSync('go', ['run', './cmd/printtags'], {
  cwd: GO_MODULE_DIR,
  encoding: 'utf8',
}).trim()

buildGoWasm({
  label: 'build-tailscale-wasm',
  moduleDir: GO_MODULE_DIR,
  outputName: 'tailscale',
  tags,
})
