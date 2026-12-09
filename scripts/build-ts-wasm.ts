/**
 * Build the custom Tailscale Go WASM runtime pair (`prebuilds/ts-wasm.wasm` +
 * `prebuilds/wasm_exec.js`) from `go/ts-wasm` against `vendor/tailscale`.
 *
 * Keeping both files produced from the exact same Go toolchain guarantees that
 * `wasm_exec.js` and `ts-wasm.wasm` never drift across Go ABI versions.
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const GO_MODULE_DIR = join(PROJECT_ROOT, 'go/ts-wasm')
const PREBUILDS_DIR = join(PROJECT_ROOT, 'prebuilds')
const OUT_WASM = join(PREBUILDS_DIR, 'ts-wasm.wasm')
const OUT_WASM_EXEC = join(PREBUILDS_DIR, 'wasm_exec.js')

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function hasBinary(name: string): boolean {
  try {
    execFileSync('which', [name], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

mkdirSync(PREBUILDS_DIR, { recursive: true })

const goroot = execFileSync('go', ['env', 'GOROOT'], { encoding: 'utf8' }).trim()
const wasmExecCandidates = [
  join(goroot, 'lib/wasm/wasm_exec.js'),
  join(goroot, 'misc/wasm/wasm_exec.js'),
]
const srcWasmExec = wasmExecCandidates.find(p => existsSync(p))
if (srcWasmExec === undefined) {
  throw new Error(`Could not locate wasm_exec.js under GOROOT=${goroot}`)
}

const tags = execFileSync('go', ['run', './cmd/printtags'], {
  cwd: GO_MODULE_DIR,
  encoding: 'utf8',
}).trim()

console.log(`[build-ts-wasm] Compiling go/ts-wasm (GOOS=js GOARCH=wasm)...`)
execFileSync(
  'go',
  ['build', '-tags', tags, '-trimpath', '-ldflags', '-s -w', '-o', OUT_WASM, '.'],
  {
    cwd: GO_MODULE_DIR,
    stdio: 'inherit',
    env: { ...process.env, GOOS: 'js', GOARCH: 'wasm' },
  },
)

if (hasBinary('wasm-opt')) {
  console.log('[build-ts-wasm] Optimizing with wasm-opt -Oz...')
  execFileSync(
    'wasm-opt',
    ['--enable-bulk-memory', '--enable-nontrapping-float-to-int', '-Oz', OUT_WASM, '-o', OUT_WASM],
    { stdio: 'inherit' },
  )
} else {
  console.warn('[build-ts-wasm] wasm-opt not found on PATH; skipping size optimization')
}

copyFileSync(srcWasmExec, OUT_WASM_EXEC)

const wasmSizeMiB = (statSync(OUT_WASM).size / (1024 * 1024)).toFixed(2)
console.log(`[build-ts-wasm] Built ${OUT_WASM} (${wasmSizeMiB} MiB, sha256=${sha256File(OUT_WASM).slice(0, 16)}...)`)
console.log(`[build-ts-wasm] Copied ${OUT_WASM_EXEC} (sha256=${sha256File(OUT_WASM_EXEC).slice(0, 16)}...)`)
