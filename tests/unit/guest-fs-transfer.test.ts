import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createKernel } from 'unkernel/node'
import { expect, it } from 'vitest'
import { GuestFsClient } from '../../src/worker/vm/fs-client.ts'

it('round-trips 160 MiB through the VM filesystem bridge', async () => {
  const dist = resolve(import.meta.dirname, '../../dist')
  const { core, kernel: kernelPath } = JSON.parse(readFileSync(resolve(dist, 'vm/distro-manifest.json'), 'utf8'))
  const kernel = await createKernel({
    worker: true, cpus: 1,
    kernel: await WebAssembly.compile(readFileSync(resolve(dist, 'dsh-browser', kernelPath))),
    distro: resolve(dist, 'dsh-browser', core), memoryMiB: 768,
    log: () => {}, onOutput: () => {},
  })
  try {
    const client = await GuestFsClient.spawn(kernel)
    try {
      const data = new Uint8Array(160 * 1024 * 1024)
      for (let i = 0; i < data.length; i += 1) data[i] = (i + (i >>> 16) + (i >>> 22)) & 255
      const start = performance.now()
      const path = '/tmp/large.bin'
      await client.writeAtomic(path, data)
      const read = await client.read(path)
      console.info(`160 MiB write + read took ${Math.round(performance.now() - start)} ms`)
      expect(read.stat.size).toBe(data.length)
      expect(createHash('sha256').update(read.bytes).digest('hex')).toBe(createHash('sha256').update(data).digest('hex'))
      const expected = { expectedKind: 'replaceIfVersion', expectedVersion: read.stat.version } as const
      const chunked = data.subarray(0, 5 * 1024 * 1024)
      const writes = await Promise.allSettled([
        client.writeAtomic(path, chunked, expected),
        client.writeAtomic(path, chunked, expected),
      ])
      expect(writes.filter(w => w.status === 'fulfilled')).toHaveLength(1)
      expect(writes.find(w => w.status === 'rejected')?.reason.code).toBe('FS_STALE_VERSION')
      await client.ping()
    } finally {
      await client.close()
    }
  } finally {
    await kernel.stop()
  }
})
