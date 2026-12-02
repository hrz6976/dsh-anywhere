import { DSH_HOME, OpfsVfs } from '../../src/worker/opfs-vfs.ts'

const worker = globalThis as unknown as DedicatedWorkerGlobalScope
const root = '/workspaces'
const path = root + '/upload.bin'
const blockSize = 1024 * 1024
let store: OpfsVfs | undefined

async function run(op: string) {
  if (op === 'open') {
    store = await OpfsVfs.open()
    return 'opened'
  }
  if (!store) throw new Error('store is closed')
  if (op === 'close') {
    await store.close()
    store = undefined
    return 'closed'
  }
  if (op === 'write') {
    const file = await store.promises.open(path, 'wx')
    const bytes = new Uint8Array(blockSize)
    for (let i = 0; i < 500; i++) await file.write(bytes.fill(i % 251))
    await file.sync()
    await file.close()
    store.linkSync(path, root + '/published.bin')
    store.unlinkSync(path)
    await store.promises.writeFile(DSH_HOME + '/config', 'boot config')
    await store.flush()
    return 'written'
  }
  if (op === 'verify') {
    const config = store.readFileSync(DSH_HOME + '/config', 'utf8')
    const results = new Uint8Array(32 * 500)
    const published = root + '/published.bin'
    const size = store.statSync(published).size
    const file = await store.prepare(published, 'r', () => store!.openFileSync(published))
    try {
      for (let i = 0; i < 500; i++) {
        const bytes = file.read(i * blockSize, blockSize) as Uint8Array<ArrayBuffer>
        const hash = await crypto.subtle.digest('SHA-256', bytes)
        results.set(new Uint8Array(hash), 32 * i)
      }
    } finally { file.close?.() }
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', results))
    return { size, config, digest: Array.from(hash, value => value.toString(16).padStart(2, '0')).join('') }
  }
  throw new Error('Unknown operation ' + op)
}

worker.addEventListener('message', event => {
  void run(String(event.data)).then(
    value => worker.postMessage({ value }),
    error => worker.postMessage({ error: String(error) }),
  )
})
