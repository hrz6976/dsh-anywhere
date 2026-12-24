import { unzipSync, zipSync } from 'fflate'
import { afterEach, expect, it, vi } from 'vitest'
import { createBackup, restoreBackup } from '../../src/worker/state-backup.ts'
import { DSH_HOME, OpfsVfs } from '../../src/worker/opfs-vfs.ts'
import { seedDefaultWorkspace } from '../../src/worker/workspace-ops.ts'
import { FakeOpfs } from './fixtures/fake-opfs.ts'

afterEach(() => vi.unstubAllGlobals())

const password = 'test-only passphrase'
const secret = DSH_HOME + '/.credentials.yaml'
const path = '/workspaces/default/run'

async function fixture() {
  const device = new FakeOpfs()
  device.install()
  const disk = await OpfsVfs.open()
  await seedDefaultWorkspace(disk)
  await disk.promises.writeFile(secret, 'fake-api-key', { mode: 0o600 })
  await disk.promises.writeFile(path, 'hello', { mode: 0o755 })
  disk.linkSync(path, path + '-copy')
  disk.symlinkSync('run', path + '-link')
  await disk.promises.writeFile('/tmp/transient', 'ignore')
  const blob = await createBackup(disk, password)
  return { device, disk, blob }
}

it('restores an encrypted profile on another device with permissions, links and no temporary files', async () => {
  const { disk, blob } = await fixture()
  const bytes = new Uint8Array(await blob.arrayBuffer())
  expect(Object.keys(unzipSync(bytes))).toEqual(['dsh-backup-v1.enc'])
  expect(new TextDecoder().decode(bytes)).not.toMatch(/fake-api-key|credentials|workspace\.json/)
  expect(new Uint8Array(await (await createBackup(disk, password)).arrayBuffer())).not.toEqual(bytes)
  await disk.close()
  new FakeOpfs().install()
  const target = await OpfsVfs.open()
  await target.promises.writeFile('/workspaces/new', 'replace me')
  await restoreBackup(target, blob, password)
  await target.close()
  const restored = await OpfsVfs.open()
  try {
    expect(restored.existsSync('/workspaces/new')).toBe(false)
    expect(restored.existsSync('/tmp/transient')).toBe(false)
    expect(restored.readFileSync(secret, 'utf8')).toBe('fake-api-key')
    expect(Number(restored.statSync(secret).mode) & 0o777).toBe(0o600)
    expect(Number(restored.statSync(path).mode) & 0o777).toBe(0o755)
    expect(restored.statSync(path).ino).toBe(restored.statSync(path + '-copy').ino)
    expect(restored.readlinkSync(path + '-link')).toBe('run')
    await expect(restored.promises.readFile(path, 'utf8')).resolves.toBe('hello')
  } finally { await restored.close() }
})

it('leaves the original profile usable after wrong passwords, damage and a failed commit', async () => {
  const { disk, device, blob } = await fixture()
  await disk.promises.writeFile(secret, 'current')
  await disk.flush()
  await expect(restoreBackup(disk, blob, 'wrong password')).rejects.toThrow()
  const contents = unzipSync(new Uint8Array(await blob.arrayBuffer()))
  contents['dsh-backup-v1.enc'][32] ^= 1
  const damaged = new Blob([zipSync(contents, { level: 0 }) as Uint8Array<ArrayBuffer>])
  await expect(restoreBackup(disk, damaged, password)).rejects.toThrow()
  device.failManifest = true
  await expect(restoreBackup(disk, blob, password)).rejects.toMatchObject({ name: 'QuotaExceededError' })
  device.failManifest = false
  expect(disk.readFileSync(secret, 'utf8')).toBe('current')
  await disk.close()
  const reopened = await OpfsVfs.open()
  expect(reopened.readFileSync(secret, 'utf8')).toBe('current')
  await reopened.close()
})
