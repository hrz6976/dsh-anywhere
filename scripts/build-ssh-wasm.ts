/**
 * Build the standalone Go SSH + loopback HTTP/WebSocket WASM runtime
 * (`prebuilds/ssh-wasm.wasm.gz` + `prebuilds/wasm_exec.js`) from `go/ssh`.
 */
import { join } from 'node:path'
import { buildGoWasm, PROJECT_ROOT } from './go-wasm-build.ts'

buildGoWasm({
  label: 'build-ssh-wasm',
  moduleDir: join(PROJECT_ROOT, 'go/ssh'),
  outputName: 'ssh-wasm',
})
