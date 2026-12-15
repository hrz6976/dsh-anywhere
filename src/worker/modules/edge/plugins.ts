import { dirname, resolve } from '#dsh-runtime/module-system/posix-path.ts'
import type { WorkerHost } from '#dsh-runtime/worker-host.ts'
import { DSH_HOME, WORKSPACES, type OpfsVfs } from '../../opfs-vfs.ts'

// The Worker boots this profile from the shared disk. pnpm's WASIX filesystem
// does not forward symlink creation, so materialize only the local package
// links its manifest owns. Leave all profile selection and rollback to DSH.
const profile = DSH_HOME + '/profiles/web'
const manifest = profile + '/package.json'
const localName = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i
const resource = /\.(?:[cm]?js|json|ya?ml|svg|png|jpe?g|webp)$/i

interface LocalPlugin {
  root: string
  files: Map<string, () => void>
}

const installed = new WeakMap<OpfsVfs, Map<string, LocalPlugin>>()

function plugins(disk: OpfsVfs) {
  let current = installed.get(disk)
  if (!current) {
    current = new Map()
    installed.set(disk, current)
  }
  return current
}

async function dependencies(disk: OpfsVfs): Promise<Record<string, string>> {
  if (!disk.existsSync(manifest)) return {}
  const data = JSON.parse(await disk.promises.readFile(manifest, 'utf8') as string)
  return data.dependencies ?? {}
}

function localRoot(disk: OpfsVfs, spec: string): string | undefined {
  if (!spec.startsWith('link:')) return
  const path = resolve(profile, spec.slice(5))
  if (!path.startsWith(WORKSPACES + '/')) return
  const root = disk.resolvePath(path, true, true).path
  if (root.startsWith(WORKSPACES + '/')) return root
}

function linkPath(disk: OpfsVfs, name: string): string {
  const link = profile + '/node_modules/' + name
  // Neither a malformed dependency key nor a symlinked scope may redirect
  // mkdir, symlink or unlink outside this profile.
  if (!localName.test(name) || disk.resolvePath(link, false, true).linked) {
    throw new Error('Invalid local plugin path: ' + name)
  }
  return link
}

function existingLink(disk: OpfsVfs, link: string): string | undefined {
  try { return disk.readlinkSync(link) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function retainFiles(disk: OpfsVfs, plugin: LocalPlugin, directory: string): Promise<void> {
  for (const entry of disk.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const path = directory + '/' + entry.name
    if (entry.isDirectory()) await retainFiles(disk, plugin, path)
    else if (entry.isFile() && resource.test(path)) plugin.files.set(path, await disk.retainSyncRead(path))
  }
}

function release(plugin?: LocalPlugin): void {
  if (!plugin) return
  for (const close of plugin.files.values()) close()
  plugin.files.clear()
}

async function mount(disk: OpfsVfs, name: string, root: string): Promise<void> {
  linkPath(disk, name)
  const source = root + '/package.json'
  if (disk.resolvePath(source).linked) throw new Error('Expected a local plugin manifest at ' + source)
  const pkg = JSON.parse(await disk.promises.readFile(source, 'utf8') as string)
  if (pkg.name !== name) throw new Error('Local plugin name mismatch: ' + name)
  const plugin: LocalPlugin = { root, files: new Map() }
  try {
    await retainFiles(disk, plugin, root)
    if (disk.realpathSync(source) !== source) throw new Error('Local plugin source changed: ' + source)
    const link = linkPath(disk, name)
    if (existingLink(disk, link) === undefined) {
      disk.mkdirSync(dirname(link), { recursive: true })
      disk.symlinkSync(root, link)
    } else if (disk.realpathSync(link) !== root) {
      throw new Error('Refusing to replace another package: ' + name)
    }
  } catch (error) {
    release(plugin)
    throw error
  }
  const current = plugins(disk)
  release(current.get(name))
  current.set(name, plugin)
}

/** Reopen plugin sources before app-boot reads their patches and synchronous module imports. */
export async function restoreProfilePlugins(disk: OpfsVfs): Promise<void> {
  for (const [name, spec] of Object.entries(await dependencies(disk))) {
    try {
      const root = localRoot(disk, spec)
      if (root) await mount(disk, name, root)
    } catch (error) {
      // A deleted or broken project should appear as an unavailable bundle,
      // without preventing the rest of the profile from starting.
      console.warn('Could not restore local plugin', name, error)
    }
  }
}

/** Complete a profile pnpm mutation after the guest exits, before execa reports completion. */
export async function prepareProfilePnpm(disk: OpfsVfs, cwd: string | undefined, args: readonly string[]) {
  if (cwd !== profile) return
  const [command, target] = args
  if (command === 'add' && target) {
    const path = target.replace(/^link:/, '')
    if (!path.startsWith('/')) return
    const root = localRoot(disk, 'link:' + path)
    if (!root) throw new Error('Local plugins must be inside ' + WORKSPACES)
    return async (exitCode: number | null | undefined) => {
      if (exitCode !== 0) return
      for (const [name, spec] of Object.entries(await dependencies(disk))) {
        if (localRoot(disk, spec) === root) await mount(disk, name, root)
      }
    }
  }
  if (command !== 'remove' || !target || !localName.test(target)) return
  const before = await dependencies(disk)
  const root = localRoot(disk, before[target] ?? '')
  if (!root) return
  const link = linkPath(disk, target)
  const previous = existingLink(disk, link)
  if (!previous || disk.resolvePath(link, true, true).path !== root) return
  return async (exitCode: number | null | undefined) => {
    if (exitCode !== 0 || Object.hasOwn(await dependencies(disk), target)) return
    // pnpm 10's hoisted linker may leave a removed link on disk. Never
    // recurse, or follow a replacement created while the command was running.
    if (existingLink(disk, linkPath(disk, target)) === previous && disk.resolvePath(link, true, true).path === root) {
      disk.unlinkSync(link)
    }
    const current = plugins(disk)
    release(current.get(target))
    current.delete(target)
  }
}

interface ProfileHmr {
  runExclusive(action: () => Promise<void>): Promise<void>
  reconcileProfile(): Promise<unknown>
}

/** DSH already watches client artifacts. Give its profile HMR the same opportunity for host modules. */
export function watchProfilePlugins(disk: OpfsVfs, host: Pick<WorkerHost, 'context'>): void {
  const ctx = host.context
  const hmr = ctx?.get('hmr') as ProfileHmr | undefined
  if (!ctx || !hmr) return
  ctx.effect(() => {
    const changed = new Set<string>()
    let timer: ReturnType<typeof setTimeout> | undefined
    const reload = async () => {
      const paths = [...changed]
      changed.clear()
      await hmr.runExclusive(async () => {
        for (const plugin of plugins(disk).values()) {
          for (const path of paths) {
            if (!path.startsWith(plugin.root + '/')) continue
            plugin.files.get(path)?.()
            plugin.files.delete(path)
            if (disk.existsSync(path) && !disk.resolvePath(path).linked && disk.statSync(path).isFile()) {
              plugin.files.set(path, await disk.retainSyncRead(path))
            }
          }
        }
        await hmr.reconcileProfile()
      })
    }
    const stop = disk.subscribe(({ kind, path }) => {
      if ((kind !== 'write' && kind !== 'remove') || !resource.test(path)) return
      for (const { root } of plugins(disk).values()) {
        if (!path.startsWith(root + '/') || path.includes('/node_modules/')) continue
        changed.add(path)
        clearTimeout(timer)
        timer = setTimeout(() => { void reload().catch(error => console.warn('Local plugin refresh failed', error)) }, 100)
        break
      }
    })
    return () => {
      stop()
      clearTimeout(timer)
      for (const plugin of plugins(disk).values()) release(plugin)
      installed.delete(disk)
    }
  }, 'Browser local plugin refresh')
}
