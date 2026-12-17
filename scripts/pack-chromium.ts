// Rebuild the optional native browser on the same Alpine image as the application.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildDrivers } from '../src/worker/modules/chromium/drivers.ts'
import { createKernel, directBackend, NetStack, nodeFs } from 'unkernel/node'
import { buildUpKernelWasm } from './build-alpine-erofs.ts'
import { chromiumParts } from './chromium/archive.ts'

const root = resolve(import.meta.dirname, '..')

async function pythonClient(tmp: string, stage: string, wheel: string, sha256: string, files: string[]) {
  const response = await fetch('https://files.pythonhosted.org/packages/' + wheel)
  if (!response.ok) throw Error(wheel + ': HTTP ' + response.status)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw Error(wheel + ': checksum mismatch')
  const path = join(tmp, 'client.whl')
  writeFileSync(path, bytes)
  execFileSync('unzip', ['-q', path, '-d', join(stage, 'py'), ...files])
}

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
/usr/lib/chromium/chromium-headless-shell --version | awk '{ print $2 }' >/out/version
test -s /out/version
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
  copyFileSync(join(tmp, 'version'), join(stage, 'version'))
  // Python client only. Both language bindings run the same driver on Edge.js.
  await pythonClient(tmp, stage,
    '60/19/1c6a627dfb336669a05bf7aab6ffb381befeae6fd15ce3520ed9c872469e/playwright-1.66.0-py3-none-manylinux_2_17_aarch64.manylinux2014_aarch64.whl',
    '105f31249b7033963135601b312c7433389845bd2cabbd73e2f5fd6e2b3e67f3',
    ['playwright/*', 'playwright-*.dist-info/*', '-x', 'playwright/driver/*'])
  await pythonClient(tmp, stage,
    'c3/cd/fb7d6cdd86ff3427c1494854f0e35437eba05142be91f530f6da75e09e19/greenlet-3.5.6-cp314-cp314-musllinux_1_2_aarch64.whl',
    '8b7c73d1cef3d9ae963e9ff03f6222df43efbb9054ffd2f1969c935b7fc84c02',
    ['greenlet/__init__.py', 'greenlet/*.so', 'greenlet.libs/*', 'greenlet-*.dist-info/*', '-x', 'greenlet/tests/*'])
  execFileSync('npm', ['install', '--prefix', tmp, '--ignore-scripts', '--no-audit', '--no-fund',
    'puppeteer@26.2.0', '@puppeteer/browsers@3.3.3', 'playwright-core@1.66.0'])
  buildDrivers(tmp, stage)

  const archive = join(tmp, 'chromium.tar.gz')
  execFileSync('tar', ['--format=gnutar', '-czf', archive, '-C', stage, 'usr', 'drivers', 'py', 'launch.py', 'bridge.py', 'cli.mjs', 'version'], {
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
