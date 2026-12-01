import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { createKernel } from 'unkernel/node'
import { expect, it } from 'vitest'
import { pythonCommands, pythonLaunchers } from '../../src/worker/modules/python/install.ts'
import { dist, manifest, servePythonPackages } from './python-fixture.ts'

it('runs core tools without Python, installs native packages on first use inside bwrap, and reuses them', async () => {
  const server = await servePythonPackages()
  const core = resolve(dist, 'dsh-browser', manifest.core)
  expect(statSync(core).size).toBeLessThan(15 * 1024 * 1024)
  const vm = await createKernel({
    worker: true, cpus: 1, distro: core,
    kernel: await WebAssembly.compile(readFileSync(resolve(dist, 'dsh-browser', manifest.kernel))),
    commands: pythonCommands(manifest.python, server.url, (): Pick<import('unkernel/web').WorkerKernel, 'exec'> => vm),
    log: () => {},
  })
  try {
    const init = await vm.exec('sh', ['-euc', pythonLaunchers(manifest.python)], { user: 'root' })
    expect(init.exitCode, init.stderr).toBe(0)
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

    expect(server.requests).toEqual([])
    const pyStdlib = await vm.exec(
      'bwrap',
      ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--bind', '/tmp', '/tmp', '--', 'python3', '-c', 'import json, pathlib, re; print("STDLIB_OK")'],
      { user: 'root', timeout: 30_000 },
    )
    expect(pyStdlib.exitCode, pyStdlib.stderr).toBe(0)
    expect(pyStdlib.stdout).toContain('STDLIB_OK')
    expect(server.requests).toEqual([manifest.python.packs.python.url])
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

    expect(server.requests).toEqual([manifest.python.packs.python.url, manifest.python.packs.packages.url])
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
    expect(server.requests).toEqual(Object.values(manifest.python.packs).map(pack => pack.url))
  } finally {
    await vm.stop()
    await server.close()
  }
})
