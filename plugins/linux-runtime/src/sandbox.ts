/**
 * `LinuxSandboxProvider` (`ctx.sandbox`): Cordis SandboxProvider backed by `bwrap` inside Linux.
 *
 * Uses Linux user/mount/PID namespaces (`CONFIG_USER_NS=y`, `CONFIG_NAMESPACES=y` in `unkernel`)
 * and resolves writable roots asynchronously via `GuestFsClient` (zero sync host `realpathSync`).
 */
import { Context } from '@deepseek-ai/cordis'
import { SandboxProvider, SandboxUnavailableError } from '@deepseek-ai/dsh-sandbox'
import type { ConfinedArgv, SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { GUEST_ROOTS, execInVm, getGuestFsClient } from '@dsh-browser/vm-bridge'

export class LinuxSandboxProvider extends SandboxProvider {
  private bwrapPath: string | null | undefined = undefined

  constructor(ctx: Context) {
    super(ctx)
  }

  private async resolveBwrap(): Promise<string> {
    if (this.bwrapPath !== undefined) {
      if (this.bwrapPath === null) {
        throw new SandboxUnavailableError('bwrap is not installed in the Linux VM image')
      }
      return this.bwrapPath
    }
    const res = await execInVm('sh', ['-c', 'command -v bwrap || true'])
    const found = res.stdout.trim()
    this.bwrapPath = found.length > 0 ? found : null
    if (this.bwrapPath === null) {
      throw new SandboxUnavailableError('bwrap is not installed in the Linux VM image')
    }
    return this.bwrapPath
  }

  override async confine(
    argv: readonly string[],
    policy: SandboxPolicy,
    signal?: AbortSignal,
  ): Promise<ConfinedArgv> {
    if (signal?.aborted) throw new SandboxUnavailableError('sandbox confine aborted')
    const bwrap = await this.resolveBwrap()
    const baseArgs: string[] = [
      bwrap,
      '--ro-bind', '/', '/',
      '--dev', '/dev',
      '--unshare-pid',
      '--proc', '/proc',
      '--die-with-parent',
    ]

    if (policy.mode === 'workspace-write') {
      const client = await getGuestFsClient()
      const rawRoots = [
        policy.workspaceRoot,
        ...(policy.additionalWritableRoots ?? []),
        GUEST_ROOTS.tmp,
      ]
      const uniqueRoots = new Set<string>()
      for (const root of rawRoots) {
        const resolved = await client.resolve(root).catch(() => ({ targetKey: root, exists: false }))
        uniqueRoots.add(resolved.targetKey)
      }
      baseArgs.push('--tmpfs', '/tmp')
      for (const root of uniqueRoots) {
        baseArgs.push('--bind', root, root)
      }
      // Keep attachments read-only to agent commands even in workspace-write mode.
      baseArgs.push('--ro-bind', GUEST_ROOTS.attachments, GUEST_ROOTS.attachments)
    }

    return {
      argv: [...baseArgs, '--', ...argv],
      enforcement: 'full',
      denialSignatures: ['read-only file system', 'permission denied'],
      runnerFailureRules: [{ fatalSignatures: ['bwrap: '] }],
    }
  }
}
