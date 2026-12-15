import type { CommandsOption, HostCommand } from 'unkernel/web'
import { HOST_TMP, USER_HOME, WORKSPACES, volume } from '../../opfs-vfs.ts'
import { assertSharedPath } from '../../vm/guest-paths.ts'
import { spawnEdge } from './index.ts'
import type { NodeCommand } from './protocol.ts'
import { linuxEnv } from '../../../shared/linux-env.ts'

const shared = [WORKSPACES, USER_HOME, HOST_TMP]
const grants = new Map<string, readonly string[]>()

// A shell can change its environment. Only a live Host-issued grant can
// enable writes, and its roots are never taken from a guest-provided list.
export function grantNodeWrites(roots: readonly string[] = shared) {
  const id = crypto.randomUUID()
  grants.set(id, roots.filter(path => volume(path)))
  return { env: { DSH_NODE_GRANT: id }, release: () => { grants.delete(id) } }
}

export function nodeMounts(env: Readonly<Record<string, string>>) {
  const writable = env.DSH_SANDBOX_MODE === 'read-only' ? [] : grants.get(env.DSH_NODE_GRANT) ?? []
  return [...new Set([...shared, ...writable])].map(path => ({ path, writable: writable.includes(path) }))
}

export function createNodeCommands(dropCaches: () => Promise<void>): CommandsOption {
  const command = (name: NodeCommand): HostCommand => async ctx => {
    ctx.signal.throwIfAborted()
    if (ctx.cwd !== '/') assertSharedPath(ctx.cwd)
    const { DSH_NODE_GRANT: _grant, ...env }: Record<string, string> = ctx.env
    const mounts = nodeMounts(ctx.env)
    // Edge.js mounts the shared volumes, not Linux's private data disk.
    if (env.TMPDIR === linuxEnv.TMPDIR) env.TMPDIR = HOST_TMP
    if (env.XDG_CACHE_HOME === linuxEnv.XDG_CACHE_HOME) delete env.XDG_CACHE_HOME
    if (env.PIP_NO_CACHE_DIR === linuxEnv.PIP_NO_CACHE_DIR) delete env.PIP_NO_CACHE_DIR
    // Workspace grants allow temporary files but keep the shared home read-only.
    if ((name === 'npm' || name === 'npx') && !mounts.some(m => m.path === USER_HOME && m.writable)
      && mounts.some(m => m.path === HOST_TMP && m.writable) && !env.NPM_CONFIG_CACHE) {
      env.npm_config_cache ??= HOST_TMP + '/.npm'
    }
    const proc = spawnEdge(name, [...ctx.args], ctx.cwd, env, mounts, true)
    const stop = () => proc.kill('SIGTERM')
    ctx.signal.addEventListener('abort', stop, { once: true })
    try {
      // kwbox stdin may stay open for the lifetime of the user's terminal.
      // Do not wait for EOF after a command that never reads from it.
      void ctx.stdin.pipeTo(proc.stdin, { signal: ctx.signal }).catch(stop)
      const [exit] = await Promise.all([
        proc.ended,
        proc.stdout.pipeTo(ctx.stdout, { preventCancel: true }),
        proc.stderr.pipeTo(ctx.stderr, { preventCancel: true }),
      ])
      return exit.type === 'exit' ? exit.code : { signal: exit.signal === 9 ? 'KILL' : 'TERM' }
    } finally {
      ctx.signal.removeEventListener('abort', stop)
      stop()
      await dropCaches()
    }
  }
  return { node: command('node'), npm: command('npm'), pnpm: command('pnpm'), npx: command('npx') }
}
