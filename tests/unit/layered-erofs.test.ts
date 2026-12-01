/**
 * Vitest integration, Range-request count, and memory/bandwidth test for the two-layer EROFS architecture:
 * - `alpine-core.<hash>.erofs` (< 15 MiB lean core with `dsh-fsd`, `bash`, `git`, `rg`, `jq`, `curl`, `bwrap`, `zip`, `unzip`)
 * - `python-extra.<hash>.erofs` (clustered lazy R2 delta with `chunkSize = 2 MiB`, `prefetch = 0`)
 */
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DistroManifest } from '../../src/shared/protocol.ts'
import {
  createPythonLayerDisk,
  MOUNT_PYTHON_LAYER_SNIPPET,
  PYTHON_LAYER_CHUNK_SIZE,
} from '../../src/worker/modules/python/index.ts'

const ROOT = resolve(import.meta.dirname, '../..')
const DIST_VM = join(ROOT, 'dist/vm/unkernel.wasm')
const MANIFEST_PATH = join(ROOT, 'dist/vm/distro-manifest.json')

interface RangeStats {
  requests: number
  bytesServed: number
}

describe('Two-layer EROFS lazy HTTP Range loading & locality clustering', () => {
  let server: Server
  let baseUrl = ''
  let distCore = ''
  let distPython = ''
  const stats: Record<string, RangeStats> = {
    '/alpine-core.erofs': { requests: 0, bytesServed: 0 },
    '/python-extra.erofs': { requests: 0, bytesServed: 0 },
  }

  beforeAll(async () => {
    expect(existsSync(DIST_VM), 'Run npm run build before unit tests').toBe(true)
    expect(existsSync(MANIFEST_PATH), 'Missing dist/vm/distro-manifest.json').toBe(true)
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as DistroManifest
    distCore = resolve(join(ROOT, 'dist/dsh-browser'), manifest.core)
    distPython = join(ROOT, 'dist/distros', manifest.pythonExtra)
    expect(existsSync(distCore)).toBe(true)
    expect(existsSync(distPython)).toBe(true)

    server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const file = pathname === '/alpine-core.erofs'
        ? distCore
        : pathname === '/python-extra.erofs'
          ? distPython
          : null
      if (!file) {
        res.writeHead(404)
        res.end()
        return
      }
      const size = statSync(file).size
      const bucket = stats[pathname]!
      bucket.requests += 1

      const range = req.headers.range
      if (typeof range === 'string' && range.startsWith('bytes=')) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range.trim())
        if (m) {
          const start = Number(m[1])
          const end = m[2] ? Math.min(size - 1, Number(m[2])) : size - 1
          const len = end - start + 1
          bucket.bytesServed += req.method === 'HEAD' ? 0 : len
          res.writeHead(206, {
            'content-type': 'application/octet-stream',
            'accept-ranges': 'bytes',
            'content-range': `bytes ${String(start)}-${String(end)}/${String(size)}`,
            'content-length': String(len),
          })
          if (req.method === 'HEAD') {
            res.end()
            return
          }
          createReadStream(file, { start, end }).pipe(res)
          return
        }
      }

      bucket.bytesServed += req.method === 'HEAD' ? 0 : size
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'accept-ranges': 'bytes',
        'content-length': String(size),
      })
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      createReadStream(file).pipe(res)
    })

    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as AddressInfo).port
    baseUrl = `http://127.0.0.1:${String(port)}`
  })

  afterAll(async () => {
    await new Promise<void>(r => server.close(() => r()))
  })

  it('keeps core EROFS < 15 MiB, reads only metazone chunks on non-Python sessions, and cuts Python Range requests by ~10x via 2 MiB chunks + tar clustering', async () => {
    const coreFileSize = statSync(distCore).size
    const pyFileSize = statSync(distPython).size
    expect(coreFileSize).toBeLessThan(15 * 1024 * 1024)
    expect(pyFileSize).toBeGreaterThan(40 * 1024 * 1024)

    const { createKernel } = await import('unkernel/node')
    const wasmModule = await WebAssembly.compile(readFileSync(DIST_VM))

    const rssBeforeBoot = process.memoryUsage().rss
    const vm = await createKernel({
      kernel: wasmModule,
      cpus: 1,
      memoryMiB: 512,
      distro: { kind: 'http', url: `${baseUrl}/alpine-core.erofs`, readOnly: true },
      disks: [createPythonLayerDisk(`${baseUrl}/python-extra.erofs`)],
      log: () => {},
      onOutput: () => {},
    })

    try {
      // 1. Mount overlay & run typical coding-agent commands (`git`, `rg`, `jq`, `curl`, `bwrap`, `dsh-fsd`)
      const mountInit = await vm.exec('sh', ['-euc', MOUNT_PYTHON_LAYER_SNIPPET], { user: 'root' })
      expect(mountInit.exitCode, mountInit.stderr).toBe(0)

      const coreSession = await vm.exec(
        'bwrap',
        [
          '--ro-bind', '/', '/',
          '--dev', '/dev',
          '--proc', '/proc',
          '--bind', '/tmp', '/tmp',
          '--',
          'bash', '-ec',
          `
            test -x /usr/local/bin/dsh-fsd
            git --version >/dev/null
            rg --version >/dev/null
            jq -n '{ok:true}' | grep -q true
            curl --version >/dev/null
            zip -v >/dev/null
            unzip -v >/dev/null
            echo CORE_TOOLS_OK
          `,
        ],
        { user: 'root' },
      )
      expect(coreSession.exitCode, coreSession.stderr).toBe(0)
      expect(coreSession.stdout).toContain('CORE_TOOLS_OK')

      const pyReqsBeforeUse = stats['/python-extra.erofs']!.requests
      const pyBytesBeforeUse = stats['/python-extra.erofs']!.bytesServed
      const rssAfterCoreOnly = process.memoryUsage().rss
      console.info(
        `[layered-erofs] non-Python session: python-extra requests=${String(pyReqsBeforeUse)}, `
        + `transferred ${(pyBytesBeforeUse / 1048576).toFixed(2)} MiB `
        + `(${((pyBytesBeforeUse / pyFileSize) * 100).toFixed(2)}% of ${(pyFileSize / 1048576).toFixed(1)} MiB), `
        + `RSS delta=${((rssAfterCoreOnly - rssBeforeBoot) / 1048576).toFixed(1)} MiB`,
      )

      // Cold boot + non-Python session reads only the front `--MZ-front` metazone (chunk 0 + end of metazone = 2 requests, 0 data blocks).
      expect(pyReqsBeforeUse).toBeLessThanOrEqual(2)
      expect(pyBytesBeforeUse).toBeLessThanOrEqual(2 * PYTHON_LAYER_CHUNK_SIZE)

      // 2a. Stdlib Python session (Bucket 0 only: `python3 + libpython + stdlib`)
      const pyStdlib = await vm.exec(
        'bwrap',
        ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--bind', '/tmp', '/tmp', '--', 'python3', '-c', 'import json, pathlib, re; print("STDLIB_OK")'],
        { user: 'root', timeout: 30_000 },
      )
      expect(pyStdlib.exitCode, pyStdlib.stderr).toBe(0)
      expect(pyStdlib.stdout).toContain('STDLIB_OK')
      const pyReqsStdlib = stats['/python-extra.erofs']!.requests
      const pyBytesStdlib = stats['/python-extra.erofs']!.bytesServed
      console.info(
        `[layered-erofs] stdlib Python: Range requests=${String(pyReqsStdlib)}, transferred ${(pyBytesStdlib / 1048576).toFixed(2)} MiB`,
      )
      expect(pyReqsStdlib).toBeLessThanOrEqual(10)

      // 2b. Heavy scientific + Office stack (`numpy, pandas, openpyxl, docx` — Buckets 0..3; leaves Buckets 4..6 untouched)
      const pyClustered = await vm.exec(
        'bwrap',
        [
          '--ro-bind', '/', '/',
          '--dev', '/dev',
          '--proc', '/proc',
          '--bind', '/tmp', '/tmp',
          '--',
          'python3', '-c',
          'import numpy as np, pandas as pd, openpyxl, docx; df = pd.DataFrame({"x": np.arange(5)}); print("ON_DEMAND_PY_OK", int(df["x"].sum()))',
        ],
        { user: 'root', timeout: 60_000 },
      )
      expect(pyClustered.exitCode, pyClustered.stderr).toBe(0)
      expect(pyClustered.stdout).toContain('ON_DEMAND_PY_OK 10')

      const pyReqsClustered = stats['/python-extra.erofs']!.requests
      const pyBytesClustered = stats['/python-extra.erofs']!.bytesServed
      console.info(
        `[layered-erofs] clustered Python/NumPy/Pandas/OpenPyXL/Docx import: Range requests=${String(pyReqsClustered)}, `
        + `transferred ${(pyBytesClustered / 1048576).toFixed(2)} MiB of ${(pyFileSize / 1048576).toFixed(2)} MiB`,
      )
      expect(pyBytesClustered).toBeGreaterThan(pyBytesBeforeUse)
      expect(pyBytesClustered).toBeLessThan(pyFileSize)
      expect(pyReqsClustered).toBeLessThanOrEqual(30)

      // 2c. Verify remaining buckets (`matplotlib`, `pptx`, `pypdf`, `pdftotext`) also load cleanly on demand
      const pyRest = await vm.exec(
        'bwrap',
        [
          '--ro-bind', '/', '/',
          '--dev', '/dev',
          '--proc', '/proc',
          '--bind', '/tmp', '/tmp',
          '--setenv', 'MPLCONFIGDIR', '/tmp/mpl',
          '--',
          'bash', '-ec',
          'pdftotext -v >/dev/null 2>&1 && python3 -c "import matplotlib, pptx, pypdf; print(\\"EXTRA_OK\\")"',
        ],
        { user: 'root', timeout: 60_000 },
      )
      expect(pyRest.exitCode, pyRest.stderr).toBe(0)
      expect(pyRest.stdout).toContain('EXTRA_OK')
    } finally {
      await vm.stop()
    }
  })
})
