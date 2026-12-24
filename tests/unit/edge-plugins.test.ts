import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkerModuleLoader } from '#dsh-runtime/module-system/module-loader.ts'
import { MemoryVfs } from '#dsh-runtime/storage/memory.ts'
import { setVmAssetReporter } from '../../src/worker/vm/assets.ts'
import { createCompositeVfs } from '../../src/worker/composite-vfs.ts'
import { DSH_HOME, DSH_ROOT, OpfsVfs } from '../../src/worker/opfs-vfs.ts'
import { configureEdge, edgeKernel, spawnPtc } from '../../src/worker/modules/edge/index.ts'
import { prepareProfilePnpm, restoreProfilePlugins, watchProfilePlugins } from '../../src/worker/modules/edge/plugins.ts'
import { FakeOpfs } from './fixtures/fake-opfs.ts'

let ios = false
vi.mock('../../src/shared/protocol.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/shared/protocol.ts')>(),
  get IOS_APP() { return ios },
}))

const profile = DSH_HOME + '/profiles/web'
const project = '/workspaces/default/decoration'
const name = '@local/decoration'
const manifest = profile + '/package.json'
const link = profile + '/node_modules/' + name
const spec = 'link:' + project
const profileJson = (deps: Record<string, string> = {}) => JSON.stringify({
  name: 'dsh-profile-web', private: true, dependencies: deps, dsh: { profile: { bundles: Object.keys(deps) } },
})
let disk: OpfsVfs

function moduleLoader() {
  const vfs = createCompositeVfs(new MemoryVfs(), disk)
  return new WorkerModuleLoader({ vfs, root: DSH_ROOT, profileDir: profile, staticModules: {} })
}

beforeEach(async () => {
  new FakeOpfs().install()
  disk = await OpfsVfs.open()
  disk.mkdirSync(profile, { recursive: true })
  disk.mkdirSync(project, { recursive: true })
  disk.writeFileSync(manifest, profileJson())
  disk.writeFileSync(project + '/package.json', JSON.stringify({
    name, type: 'module', exports: { '.': './index.js', './client': './client.js' },
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
  }))
  disk.writeFileSync(project + '/cordis.patch.yml', '- insert:\n    - name: "@local/decoration"\n')
  disk.writeFileSync(project + '/index.js', "import { value } from './helper.js'; export function apply(){return value}")
  disk.writeFileSync(project + '/helper.js', 'export const value = 1')
  disk.writeFileSync(project + '/client.js', 'window.__ModuleLoader__.load({})'.padEnd(70_000))
})

afterEach(async () => {
  ios = false
  setVmAssetReporter(() => {})
  vi.useRealTimers()
  await disk.close()
  vi.unstubAllGlobals()
})

async function add() {
  const finish = await prepareProfilePnpm(disk, profile, ['add', project, '--save-exact'])
  disk.writeFileSync(manifest, profileJson({ [name]: spec }))
  await finish!(0)
}

async function evictHandles() {
  for (let i = 0; i < 135; i++) await disk.promises.writeFile('/workspaces/f' + i, '')
}

function mockEdge() {
  vi.useFakeTimers()
  const workers: Worker[] = []
  vi.stubGlobal('self', { crossOriginIsolated: true, location: new URL('https://example.test/dsh-browser/worker.js') })
  vi.stubGlobal('Worker', class {
    constructor() { workers.push(this as unknown as Worker) }
    postMessage = vi.fn()
    terminate = vi.fn()
  })
  configureEdge(disk, { edge: 'edge.webc.gz', edgeBytes: 123 })
  const lookup = () => edgeKernel.spawn('pnpm', ['config', 'get', 'registry'], { cwd: profile })
  const exit = (worker: Worker, code = 0) => worker.onmessage!(new MessageEvent('message', { data: { type: 'exit', code } }))
  return { workers, lookup, exit }
}

it('keeps local folders in the workspace environment out of PTC mounts', async () => {
  const { workers } = mockEdge()
  const roots = [project, '/mnt', '/mnt/docs', '/tmp'].map(path => ({ path, writable: true }))
  const proc = spawnPtc([], project, roots)
  try {
    expect(workers[0].postMessage).toHaveBeenCalledWith(expect.objectContaining({ mounts: ['/workspaces', '/tmp'] }))
  } finally {
    proc.kill('SIGKILL')
    await proc.ended
  }
})

describe('Edge profile plugins', () => {
  it('clears pending Edge.js download progress when the worker is killed', async () => {
    const { workers } = mockEdge()
    const report = vi.fn()
    setVmAssetReporter(report)
    const proc = await edgeKernel.spawn('node', [], {})
    const download = { event: 'vm-component', name: 'edge', progress: { loaded: 10, total: 123 } }
    workers[0].onmessage!(new MessageEvent('message', { data: { type: 'download', download } }))
    expect(report).toHaveBeenCalledWith(download)
    proc.kill('SIGKILL')
    await proc.ended
    expect(report).toHaveBeenLastCalledWith({ ...download, progress: null })
  })

  it('reuses a warm runtime for queued commands, resets the idle timer and isolates different grants', async () => {
    const { workers, lookup, exit } = mockEdge()
    const first = await lookup()
    const second = await lookup()
    await first.stdin.close()
    expect(workers).toHaveLength(1)
    const worker = workers[0]
    expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'launch', env: expect.objectContaining({ UV_THREADPOOL_SIZE: '1' }),
    }))
    exit(worker, 1)
    expect(await first.ended).toMatchObject({ code: 1 })
    await second.stdin.close()
    expect(workers).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(6000)
    expect(worker.postMessage).not.toHaveBeenCalledWith({ type: 'shutdown' })
    exit(worker)
    await second.ended
    const other = await edgeKernel.spawn('node', [], { cwd: profile })
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'shutdown' })
    expect(workers).toHaveLength(2)
    exit(workers[1])
    await other.ended
    await vi.advanceTimersByTimeAsync(5000)
    expect(workers[1].postMessage).toHaveBeenCalledWith({ type: 'shutdown' })
    const fresh = await edgeKernel.spawn('node', [], { cwd: profile })
    expect(workers).toHaveLength(3)
    fresh.kill('SIGKILL')
    expect(await fresh.ended).toMatchObject({ type: 'signal', signal: 9 })
    expect(workers[2].terminate).toHaveBeenCalledOnce()
  })

  it('shuts down an idle iOS pool immediately and only forces its own worker to terminate', async () => {
    ios = true
    const { workers, exit } = mockEdge()
    const first = await edgeKernel.spawn('node', [], {})
    exit(workers[0])
    await first.ended
    await vi.advanceTimersByTimeAsync(0)
    expect(workers[0].postMessage).toHaveBeenCalledWith({ type: 'shutdown' })
    expect(workers[0].terminate).not.toHaveBeenCalled()
    const next = await edgeKernel.spawn('node', [], {})
    await vi.advanceTimersByTimeAsync(1000)
    expect(workers[0].terminate).toHaveBeenCalledOnce()
    expect(workers[1].terminate).not.toHaveBeenCalled()
    next.kill('SIGKILL')
  })

  it('releases the profile queue after cancellation and crashes', async () => {
    const { workers, lookup, exit } = mockEdge()
    const first = await lookup()
    await first.stdin.close()
    const cancelled = await lookup()
    const next = await lookup()
    const closing = cancelled.stdin.close()
    cancelled.kill('SIGTERM')
    await closing
    expect(await cancelled.ended).toMatchObject({ type: 'signal', signal: 15 })
    expect(workers).toHaveLength(1)
    const failed = expect(first.ended).rejects.toThrow('Out of memory')
    workers[0].onerror!({ message: 'Out of memory', preventDefault() {} } as ErrorEvent)
    await failed
    await next.stdin.close()
    expect(workers[0].terminate).toHaveBeenCalledOnce()
    expect(workers).toHaveLength(2)
    exit(workers[1])
    expect(await next.ended).toEqual({ type: 'exit', code: 0 })
    await vi.advanceTimersByTimeAsync(5000)
  })

  it('materializes local links, exposes the host dependency graph and restores large client files across boots', async () => {
    await add()
    expect(disk.realpathSync(link)).toBe(project)
    await disk.close()
    disk = await OpfsVfs.open()
    disk.unlinkSync(link)
    await restoreProfilePlugins(disk)
    await evictHandles()
    const loader = moduleLoader()
    const require = loader.requireFrom(profile)
    expect((require(name) as { apply(): number }).apply()).toBe(1)
    expect(disk.readFileSync(require.resolve(name + '/client'), 'utf8')).toHaveLength(70_000)
    expect(disk.readFileSync(link + '/cordis.patch.yml', 'utf8')).toContain(name)
    const cache = require.cache
    expect(cache[link + '/index.js'].loaded).toBe(true)
    expect(cache[link + '/index.js'].children[0]).toBe(cache[link + '/helper.js'])
    expect(() => loader.requireFrom(DSH_ROOT)(name)).toThrow(/cannot resolve/)
    const remove = await prepareProfilePnpm(disk, profile, ['remove', name, '--config.registry=example'])
    disk.writeFileSync(manifest, profileJson())
    await remove!(0)
    expect(disk.existsSync(link)).toBe(false)
    expect(disk.existsSync(project + '/index.js')).toBe(true)
  })

  it('refreshes a changed import through the same CommonJS cache that HMR evicts', async () => {
    await add()
    const require = moduleLoader().requireFrom(profile)
    expect((require(name) as { apply(): number }).apply()).toBe(1)
    const cache = require.cache
    const reconcileProfile = vi.fn(async () => {
      delete cache[link + '/index.js']
      delete cache[link + '/helper.js']
    })
    let stop!: () => void
    watchProfilePlugins(disk, { context: {
      effect: setup => { stop = setup() },
      get: () => ({ runExclusive: (f: () => Promise<void>) => f(), reconcileProfile }),
      provide() {}, plugin: async () => {}, fiber: { dispose: async () => {} }, logger: { exporter() {} },
    } })
    vi.useFakeTimers()
    disk.writeFileSync('/workspaces/default/temp.js', 'export const value = 42')
    disk.renameSync('/workspaces/default/temp.js', project + '/helper.js')
    disk.writeFileSync(project + '/client.js', 'updated'.padEnd(80_000))
    await vi.advanceTimersByTimeAsync(150)
    expect(reconcileProfile).toHaveBeenCalledOnce()
    expect((require(name) as { apply(): number }).apply()).toBe(42)
    disk.writeFileSync(project + '/replacement.js', 'export const value = 3')
    disk.writeFileSync(project + '/package.json', JSON.stringify({ name, exports: './replacement.js' }))
    expect(require.resolve(name)).toBe(link + '/replacement.js')
    stop()
    await vi.advanceTimersByTimeAsync(150)
    expect(reconcileProfile).toHaveBeenCalledOnce()
  })

  it('only removes the exact former link after a successful dependency removal', async () => {
    await add()
    const remove = await prepareProfilePnpm(disk, profile, ['remove', name])
    await remove!(1)
    await remove!(0)
    expect(disk.realpathSync(link)).toBe(project)
    disk.unlinkSync(link)
    disk.symlinkSync('/workspaces/default', link)
    disk.writeFileSync(manifest, profileJson())
    await remove!(0)
    expect(disk.realpathSync(link)).toBe('/workspaces/default')
  })

  it('retains new bytes across eviction until the final reader releases the file', async () => {
    const path = project + '/client.js'
    const release = await disk.retainSyncRead(path)
    const other = await disk.retainSyncRead(path)
    await disk.promises.writeFile(path, 'updated'.padEnd(100_000))
    release()
    release()
    await evictHandles()
    expect(disk.readFileSync(path, 'utf8')).toHaveLength(100_000)
    other()
    expect(() => disk.readFileSync(path, 'utf8')).toThrow('ERR_DSH_VFS_DEFERRED')
    expect(await disk.promises.readFile(path, 'utf8')).toHaveLength(100_000)
  })

  it('does not publish a link on failure, name mismatch, or replacement of another package', async () => {
    const finish = await prepareProfilePnpm(disk, profile, ['add', project])
    disk.writeFileSync(manifest, profileJson({ [name]: spec }))
    await finish!(1)
    expect(disk.existsSync(link)).toBe(false)
    disk.writeFileSync(manifest, profileJson({ wrong: spec }))
    await expect(finish!(0)).rejects.toThrow(/name mismatch/)
    expect(disk.existsSync(profile + '/node_modules/wrong')).toBe(false)
    disk.mkdirSync(profile + '/node_modules/@local', { recursive: true })
    disk.symlinkSync('/workspaces/default', link)
    await expect(add()).rejects.toThrow(/another package/)
    expect(disk.realpathSync(link)).toBe('/workspaces/default')
  })

  it('rejects paths that escape the workspace, profile or a scoped package directory', async () => {
    disk.symlinkSync(DSH_HOME, '/workspaces/default/escape')
    await expect(prepareProfilePnpm(disk, profile, ['add', '/workspaces/default/escape'])).rejects.toThrow(/inside/)
    await expect(prepareProfilePnpm(disk, profile, ['add', DSH_HOME])).rejects.toThrow(/inside/)
    disk.mkdirSync(profile + '/node_modules')
    disk.symlinkSync('/workspaces/default', profile + '/node_modules/@local')
    await expect(add()).rejects.toThrow(/Invalid local plugin path/)
    expect(disk.realpathSync(project)).toBe(project)
    expect(await prepareProfilePnpm(disk, project, ['add', project])).toBeUndefined()
    expect(await prepareProfilePnpm(disk, profile, ['remove', '../other'])).toBeUndefined()
  })
})
