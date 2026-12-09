/**
 * Shared Go `GOOS=js GOARCH=wasm` builder that compiles a module, optionally runs `wasm-opt -Oz`,
 * emits a gzip-compressed `prebuilds/<name>.wasm.gz` (matching the `.gz` prebuild convention),
 * and keeps `prebuilds/wasm_exec.js` synchronized with the exact same Go toolchain.
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const PREBUILDS_DIR = join(PROJECT_ROOT, 'prebuilds')

function sha256(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex')
}

function hasBinary(name: string): boolean {
  try {
    execFileSync('which', [name], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

export function buildGoWasm(options: {
  readonly label: string
  readonly moduleDir: string
  readonly outputName: string
  readonly tags?: string
}): void {
  mkdirSync(PREBUILDS_DIR, { recursive: true })

  const goroot = execFileSync('go', ['env', 'GOROOT'], { encoding: 'utf8' }).trim()
  const srcWasmExec = [
    join(goroot, 'lib/wasm/wasm_exec.js'),
    join(goroot, 'misc/wasm/wasm_exec.js'),
  ].find(p => existsSync(p))
  if (srcWasmExec === undefined) {
    throw new Error(`Could not locate wasm_exec.js under GOROOT=${goroot}`)
  }

  const tmp = mkdtempSync(join(tmpdir(), `dsh-go-wasm-${options.outputName}-`))
  const tmpWasm = join(tmp, `${options.outputName}.wasm`)
  const outGz = join(PREBUILDS_DIR, `${options.outputName}.wasm.gz`)
  const outWasmExec = join(PREBUILDS_DIR, 'wasm_exec.js')

  try {
    const args = ['build']
    if (options.tags) args.push('-tags', options.tags)
    args.push('-trimpath', '-ldflags', '-s -w', '-o', tmpWasm, '.')

    console.log(`[${options.label}] Compiling ${options.moduleDir} (GOOS=js GOARCH=wasm)...`)
    execFileSync('go', args, {
      cwd: options.moduleDir,
      stdio: 'inherit',
      env: { ...process.env, GOOS: 'js', GOARCH: 'wasm' },
    })

    if (hasBinary('wasm-opt')) {
      console.log(`[${options.label}] Optimizing with wasm-opt -Oz...`)
      execFileSync(
        'wasm-opt',
        ['--enable-bulk-memory', '--enable-nontrapping-float-to-int', '-Oz', tmpWasm, '-o', tmpWasm],
        { stdio: 'inherit' },
      )
    } else {
      console.warn(`[${options.label}] wasm-opt not found on PATH; skipping size optimization`)
    }

    const rawBytes = readFileSync(tmpWasm)
    const gzBytes = gzipSync(rawBytes, { level: 9 })
    writeFileSync(outGz, gzBytes)
    copyFileSync(srcWasmExec, outWasmExec)

    const rawMiB = (rawBytes.byteLength / (1024 * 1024)).toFixed(2)
    const gzMiB = (gzBytes.byteLength / (1024 * 1024)).toFixed(2)
    console.log(
      `[${options.label}] Built ${outGz} (${gzMiB} MiB gz, ${rawMiB} MiB raw, sha256=${sha256(gzBytes).slice(0, 16)}...)`,
    )
    console.log(
      `[${options.label}] Synced ${outWasmExec} (sha256=${sha256(readFileSync(outWasmExec)).slice(0, 16)}...)`,
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
