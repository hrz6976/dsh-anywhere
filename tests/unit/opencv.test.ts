import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createKernel } from 'unkernel/node'
import { expect, it } from 'vitest'
import { OPENCV_VERSION } from '../../scripts/pack-opencv.ts'
import { packageCommands, packageLaunchers } from '../../src/worker/vm/package-install.ts'
import { dist, manifest, servePythonPackages } from './python-fixture.ts'

it('loads cv2 through python-packages on first import inside bwrap and supports core ops + codecs', async () => {
  expect(manifest.packages).not.toHaveProperty('opencv')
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

    const listBefore = await vm.exec('/run/kw/bin/dsh-get', ['--list'], { user: 'root' })
    expect(listBefore.exitCode, listBefore.stderr).toBe(0)
    expect(listBefore.stdout).not.toContain('opencv')
    expect(listBefore.stdout).toMatch(/python-packages\s+.*\(not installed\)/)
    expect(server.requests).toEqual([])

    const pyScript = `
import importlib.metadata
import cv2
from cv2 import Canny, GaussianBlur, cvtColor, COLOR_BGR2GRAY, imencode, imdecode, IMREAD_COLOR
import numpy as np

assert cv2.__version__ == "${OPENCV_VERSION}", cv2.__version__
assert importlib.metadata.version("opencv-python-headless") == "${OPENCV_VERSION}"

img = np.zeros((64, 64, 3), dtype=np.uint8)
cv2.rectangle(img, (8, 8), (56, 56), (40, 180, 240), -1)
cv2.circle(img, (32, 32), 14, (255, 255, 255), 2)

gray = cvtColor(img, COLOR_BGR2GRAY)
blur = GaussianBlur(gray, (5, 5), 0)
edges = Canny(blur, 50, 150)
assert int(edges.sum()) > 0, "expected non-zero Canny edges"

for ext in (".png", ".jpg", ".webp", ".tif"):
    ok, buf = imencode(ext, img)
    assert ok and buf.size > 0, f"imencode failed for {ext}"
    decoded = imdecode(buf, IMREAD_COLOR)
    assert decoded is not None and decoded.shape == img.shape, f"imdecode failed for {ext}"

print("OPENCV_OK", cv2.__version__)
`

    const first = await vm.exec(
      'bwrap',
      ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--bind', '/tmp', '/tmp', '--', 'python3', '-c', pyScript],
      { user: 'root', timeout: 120_000 },
    )
    expect(first.exitCode, first.stderr).toBe(0)
    expect(first.stdout).toContain(`OPENCV_OK ${OPENCV_VERSION}`)
    expect(server.requests).toEqual([
      manifest.packages.python.url,
      manifest.packages['python-packages'].url,
    ])

    const second = await vm.exec(
      'bwrap',
      ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--bind', '/tmp', '/tmp', '--', 'python3', '-c', 'from cv2 import __version__; print(__version__)'],
      { user: 'root', timeout: 30_000 },
    )
    expect(second.exitCode, second.stderr).toBe(0)
    expect(second.stdout.trim()).toBe(OPENCV_VERSION)
    expect(server.requests).toEqual([
      manifest.packages.python.url,
      manifest.packages['python-packages'].url,
    ])

    const listAfter = await vm.exec('/run/kw/bin/dsh-get', ['--list'], { user: 'root' })
    expect(listAfter.exitCode, listAfter.stderr).toBe(0)
    expect(listAfter.stdout).toMatch(/python-packages\s+.*\(installed\)/)

    const getAgain = await vm.exec('/run/kw/bin/dsh-get', ['python-packages'], { user: 'root' })
    expect(getAgain.exitCode, getAgain.stderr).toBe(0)
    expect(getAgain.stderr).toContain('python-packages: already installed')
  } finally {
    await vm.stop()
    await server.close()
  }
}, 240_000)
