// Rebuild the optional native browser on the same Alpine image as the application.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildSync } from 'esbuild'
import { createKernel, directBackend, NetStack, nodeFs } from 'unkernel/node'
import { buildUpKernelWasm } from './build-alpine-erofs.ts'
import { chromiumCommands, chromiumParts } from './chromium/archive.ts'

const root = resolve(import.meta.dirname, '..')
const wheel = 'https://files.pythonhosted.org/packages/d5/d2/cc4dc1271e464942db7ee278baae2daa99ee77cb2af744025c04da585a3e/websocket_client-1.9.2-py3-none-any.whl'
const wheelSha256 = 'e1a673830a9c7bfa47b1cd3d5e4178f4c9651d80a4eab02c9c23a1c3ec6250ce'

async function extractNative(tmp: string) {
  const { upKernel } = await buildUpKernelWasm(root)
  const vm = await createKernel({
    kernel: await WebAssembly.compile(new Uint8Array(upKernel)),
    memoryMiB: 2048, cpus: 1,
    distro: join(root, 'prebuilds/alpine-core.erofs'),
    mounts: { '/out': { fs: nodeFs(tmp) } },
    net: new NetStack({ backend: directBackend(), hostLoopback: false, log: () => {} }),
    log: () => {}, onOutput: () => {},
  })
  try {
    const result = await vm.exec('sh', ['-ec', String.raw`
set -eu
apk add --no-cache chromium-headless-shell
cd /
# NSS also loads crypto modules at runtime. Include their dependencies.
nss="usr/lib/libsoftokn3.so usr/lib/libfreebl*.so usr/lib/libnssckbi.so usr/lib/libssl3.so"
for file in usr/lib/chromium/chromium-headless-shell $nss; do
  ldd "/$file" >> /tmp/libraries
done
awk '$2 == "=>" && $3 ~ /^\/usr\/lib\// {print substr($3, 2)}' /tmp/libraries | sort -u >/tmp/paths
tar -chf /out/native.tar usr/lib/chromium/chromium-headless-shell usr/lib/chromium/*.pak \
  usr/lib/chromium/locales usr/lib/chromium/v8_context_snapshot.bin usr/share/icu $nss -T /tmp/paths
`], { user: 'root', timeout: 600_000 })
    if (result.exitCode !== 0) throw Error(result.stdout + result.stderr)
    console.log(result.stdout.split('\n').find(line => line.includes('Installing chromium-headless-shell')))
  } finally {
    await vm.stop()
  }
}

async function pack(tmp: string) {
  console.log('Preparing Alpine Chromium and its shared libraries…')
  await extractNative(tmp)
  const stage = join(tmp, 'stage')
  mkdirSync(join(stage, 'usr/bin'), { recursive: true })
  execFileSync('tar', ['-xf', join(tmp, 'native.tar'), '-C', stage])
  const response = await fetch(wheel)
  if (!response.ok) throw Error('websocket-client: HTTP ' + response.status)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (createHash('sha256').update(bytes).digest('hex') !== wheelSha256) throw Error('websocket-client checksum mismatch')
  writeFileSync(join(stage, 'websocket.whl'), bytes)

  execFileSync('npm', ['install', '--prefix', tmp, '--ignore-scripts', '--no-audit', '--no-fund', 'puppeteer-core@26.2.0'])
  copyFileSync(join(import.meta.dirname, 'chromium/runner.mjs'), join(tmp, 'runner.mjs'))
  buildSync({
    entryPoints: [join(tmp, 'runner.mjs')], outfile: join(stage, 'runner.cjs'),
    platform: 'node', target: 'node22', format: 'cjs', bundle: true, minify: true,
  })
  copyFileSync(join(import.meta.dirname, 'chromium/launch.py'), join(stage, 'launch.py'))
  for (const command of chromiumCommands) {
    const launcher = '#!/bin/sh\nexec python3 /run/dsh-tools/chromium/launch.py "${0##*/}" "$@"\n'
    writeFileSync(join(stage, 'usr/bin', command), launcher, { mode: 0o755 })
  }

  const archive = join(tmp, 'chromium.tar.gz')
  execFileSync('tar', ['--format=gnutar', '-czf', archive, '-C', stage, 'usr', 'runner.cjs', 'launch.py', 'websocket.whl'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  })
  const data = readFileSync(archive)
  const size = Math.ceil(data.length / chromiumParts.length)
  chromiumParts.forEach((path, i) => writeFileSync(path, data.subarray(i * size, (i + 1) * size)))
  console.log('Packed chromium.tar.gz', data.length, 'bytes', createHash('sha256').update(data).digest('hex'))
}

const tmp = mkdtempSync(join(tmpdir(), 'dsh-chromium-'))
try {
  await pack(tmp)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
