import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { createKernel } from 'unkernel/node'
import { expect, it } from 'vitest'
import { packageCommands, packageLaunchers } from '../../src/worker/vm/package-install.ts'
import { dist, manifest, servePythonPackages } from './python-fixture.ts'

it('runs core tools without Python, installs native packages on first use inside bwrap, and reuses them', async () => {
  const server = await servePythonPackages()
  const core = resolve(dist, manifest.core)
  expect(statSync(core).size).toBeLessThan(15 * 1024 * 1024)
  const vm = await createKernel({
    worker: true, cpus: 1, distro: core,
    kernel: await WebAssembly.compile(readFileSync(resolve(dist, 'dsh-browser', manifest.kernel))),
    commands: packageCommands(manifest.packages, server.url, (): Pick<import('unkernel/web').WorkerKernel, 'exec'> => vm),
    log: () => {},
  })
  try {
    const init = await vm.exec('sh', ['-euc', packageLaunchers(manifest.packages)], { user: 'root' })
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
        file --version >/dev/null
        git --version >/dev/null
        less --version >/dev/null
        patch --version >/dev/null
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
    expect(server.requests).toEqual([manifest.packages.python.url])
    const pyOffice = await vm.exec(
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
    expect(pyOffice.exitCode, pyOffice.stderr).toBe(0)
    expect(pyOffice.stdout).toContain('ON_DEMAND_PY_OK 10')

    expect(server.requests).toEqual([manifest.packages.python.url, manifest.packages['python-packages'].url])
    const info = await vm.exec('bash', ['-ec', `
      python3 -c 'from pypdf import PdfWriter; w = PdfWriter(); w.add_blank_page(width=72, height=72); w.write("/tmp/page.pdf")'
      pdfinfo /tmp/page.pdf | grep -Eq "^Pages: +1$"
    `], { user: 'root' })
    expect(info.exitCode, info.stderr).toBe(0)
    expect(server.requests).toEqual(['python', 'python-packages', 'poppler-utils'].map(name => manifest.packages[name].url))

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
        `pdftoppm -r 12 -singlefile /tmp/page.pdf /tmp/page
         test "$(head -n 1 /tmp/page.ppm)" = P6
         test "$(fc-match -f '%{family}' 'Microsoft YaHei')" = 'Noto Sans SC'
         pdftotext /tmp/page.pdf /tmp/page.txt
         python3 -c 'import matplotlib, pptx, pypdf; print("EXTRA_OK")'`,
      ],
      { user: 'root', timeout: 60_000 },
    )
    expect(pyRest.exitCode, pyRest.stderr).toBe(0)
    expect(pyRest.stdout).toContain('EXTRA_OK')
    expect(server.requests).toEqual(['python', 'python-packages', 'poppler-utils', 'fonts'].map(name => manifest.packages[name].url))
  } finally {
    await vm.stop()
    await server.close()
  }
}, 240_000)
