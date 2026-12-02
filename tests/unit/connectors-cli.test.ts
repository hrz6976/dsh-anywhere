import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createKernel } from 'unkernel/node'
import { expect, it } from 'vitest'
import { packageCommands, packageLaunchers } from '../../src/worker/vm/package-install.ts'
import { dist, manifest, servePythonPackages } from './python-fixture.ts'

it('lazy-installs connectors (lark-cli and wecom-cli) on first use without downloading python and reuses them inside bwrap', async () => {
  const server = await servePythonPackages()
  const core = resolve(dist, manifest.core)
  const vm = await createKernel({
    worker: true, cpus: 1, distro: core,
    kernel: await WebAssembly.compile(readFileSync(resolve(dist, 'dsh-browser', manifest.kernel))),
    commands: packageCommands(manifest.packages, server.url, (): Pick<import('unkernel/web').WorkerKernel, 'exec'> => vm),
    log: () => {},
  })
  try {
    const init = await vm.exec('sh', ['-euc', packageLaunchers(manifest.packages)], { user: 'root' })
    expect(init.exitCode, init.stderr).toBe(0)
    expect(server.requests).toEqual([])

    const larkVersion = await vm.exec(
      'bwrap',
      ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--bind', '/tmp', '/tmp', '--', 'lark-cli', '--version'],
      { user: 'root', timeout: 30_000 },
    )
    expect(larkVersion.exitCode, larkVersion.stderr).toBe(0)
    expect(larkVersion.stdout).toMatch(/^lark-cli version \d+\.\d+\.\d+/)

    const larkAuth = await vm.exec(
      'bwrap',
      ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--bind', '/tmp', '/tmp', '--', 'lark-cli', 'auth', 'status', '--verify', '--json'],
      { user: 'root', timeout: 30_000 },
    )
    expect(larkAuth.exitCode).toBe(3)
    expect(larkAuth.stderr).toContain('"not_configured"')

    const wecomVersion = await vm.exec(
      'bwrap',
      ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--bind', '/tmp', '/tmp', '--', 'wecom-cli', '--version'],
      { user: 'root', timeout: 30_000 },
    )
    expect(wecomVersion.exitCode, wecomVersion.stderr).toBe(0)
    expect(wecomVersion.stdout).toMatch(/^wecom-cli \d+\.\d+\.\d+/)

    const wecomAuth = await vm.exec(
      'bwrap',
      ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--bind', '/tmp', '/tmp', '--', 'wecom-cli', 'auth', 'show'],
      { user: 'root', timeout: 30_000 },
    )
    expect(wecomAuth.exitCode, wecomAuth.stderr).toBe(0)
    expect(wecomAuth.stdout.trim()).toBe('Status: unauthorized')

    expect(server.requests).toEqual([manifest.packages.connectors.url])
  } finally {
    await vm.stop()
    await server.close()
  }
}, 120_000)
