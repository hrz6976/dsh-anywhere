/**
 * `LinuxSandboxProvider` (`ctx.sandbox`): Cordis SandboxProvider backed by `bwrap` inside Linux.
 *
 * Uses Linux user/mount/PID namespaces (`CONFIG_USER_NS=y`, `CONFIG_NAMESPACES=y` in `unkernel`)
 * and resolves writable roots against the shared filesystem.
 */
import { confinePtc, ptcExecutable } from './ptc.ts'
import { Context } from '@deepseek-ai/cordis'
import { SandboxProvider, SandboxUnavailableError } from '@deepseek-ai/dsh-sandbox'
import type { ConfinedArgv, SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { execInVm } from '@dsh-browser/vm-bridge'
import { linuxEnv } from '../../../src/shared/linux-env.ts'

// Preserve the host's resolved roots across subprocess.spawn. The command
// bridge runs outside bwrap and cannot infer these from the Linux mount table.
const commandRoots = new WeakMap<readonly string[], readonly string[]>()
export function commandWriteRoots(argv: readonly string[]): readonly string[] | undefined {
  return commandRoots.get(argv) ?? (argv[0]?.endsWith('/bwrap') ? [] : undefined)
}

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
    if (argv[0] === ptcExecutable) return confinePtc(argv, policy)
    const bwrap = await this.resolveBwrap()
    const baseArgs: string[] = [
      bwrap,
      '--ro-bind', '/', '/',
      '--dev', '/dev',
      '--unshare-pid',
      '--proc', '/proc',
      '--die-with-parent',
      '--setenv', 'DSH_SANDBOX_MODE', policy.mode,
    ]

    let writable: string[] = []
    if (policy.mode === 'workspace-write') {
      const uniqueRoots = new Set<string>(['/tmp'])
      for (const requiredRoot of [policy.workspaceRoot, tmpdir()]) {
        await mkdir(requiredRoot, { recursive: true })
        uniqueRoots.add(await realpath(requiredRoot))
      }
      for (const root of policy.additionalWritableRoots ?? []) {
        if ((await stat(root).catch(() => undefined))?.isDirectory()) uniqueRoots.add(await realpath(root))
      }
      baseArgs.push('--bind', '/root', '/root')
      baseArgs.push('--ro-bind', '/root/.dsh', '/root/.dsh')
      // Linux scratch space includes the cache. Keep it out of host write grants.
      baseArgs.push('--bind', linuxEnv.TMPDIR, linuxEnv.TMPDIR)
      for (const root of uniqueRoots) {
        baseArgs.push('--bind', root, root)
      }
      writable = [...uniqueRoots]
      baseArgs.push('--setenv', 'DSH_SANDBOX_ROOTS', writable.join(':'))
    }

    const confined = [...baseArgs, '--', ...argv]
    commandRoots.set(confined, writable)
    return {
      argv: confined,
      enforcement: 'full',
      denialSignatures: ['read-only file system', 'permission denied'],
      runnerFailureRules: [{ fatalSignatures: ['bwrap: '] }],
    }
  }
}
