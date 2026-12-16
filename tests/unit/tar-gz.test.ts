import { expect, it } from 'vitest'
import { extractTarStream } from '../../src/worker/vm/tar-gz.ts'

it('skips unwanted entries and their padding across chunk boundaries', async () => {
  const bytes = new Uint8Array(512 * 8)
  const enc = new TextEncoder()
  for (const [offset, name, size] of [[0, './skip', 701], [1536, './keep', 3], [2560, 'empty', 0]] as const) {
    bytes.set(enc.encode(name), offset)
    bytes.set(enc.encode(size.toString(8)), offset + 124)
    bytes.fill(7, offset + 512, offset + 512 + size)
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let pos = 0; pos < bytes.length; pos += 79) controller.enqueue(bytes.subarray(pos, pos + 79))
      controller.close()
    },
  })
  const entries = await extractTarStream(stream, name => name !== 'skip')
  expect([...entries.keys()]).toEqual(['keep', 'empty'])
  expect(entries.get('keep')).toEqual(Uint8Array.of(7, 7, 7))
})
