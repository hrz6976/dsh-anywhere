/**
 * The Worker's shell: just-bash over the harness VFS, with dsh-browser's extensions registered as
 * just-bash custom commands.
 *
 * Permission model (one place, aligned with just-bash's "the shell sees what it is given"):
 * - Filesystem: the harness sandbox's `landlock-run` grants (computed upstream from the session's
 *   file policy) become a {@link SandboxFileSystem} handed to just-bash. Every command — built-in or
 *   custom, `git` included — reads and writes through it, so confinement needs no per-command code.
 * - Execution: just-bash execution limits bound runaway scripts (the host Worker runs them inline).
 * - Network: `curl` may reach any URL the browser's CORS policy allows (the same reach as the page).
 */
import { Bash, type CustomCommand, type IFileSystem } from 'just-bash/browser'
import { archiveCommands } from './commands/archive.ts'
import { gitCommand } from './commands/git.ts'
import { pdftotextCommand } from './commands/pdftotext.ts'
import { pythonCommands } from './commands/python.ts'
import { rgCommand } from './commands/rg.ts'
import { unameCommand } from './commands/uname.ts'
import { type Grants, SandboxFileSystem } from './sandbox-fs.ts'
import { VfsFileSystem } from './vfs-fs.ts'

/** Extensions registered into every shell. */
export const CUSTOM_COMMANDS: CustomCommand[] = [gitCommand, pdftotextCommand, rgCommand, unameCommand, ...archiveCommands, ...pythonCommands]

const vfsFileSystem = new VfsFileSystem()

export interface ShellOptions {
  readonly cwd: string
  readonly env: Record<string, string>
  /** Sandbox grants from `landlock-run`; absent means unconfined (the user's own terminal). */
  readonly grants?: Grants
}

export function createShell({ cwd, env, grants }: ShellOptions): Bash {
  const fs: IFileSystem = grants === undefined ? vfsFileSystem : new SandboxFileSystem(vfsFileSystem, grants, cwd)
  return new Bash({
    fs,
    cwd,
    env,
    customCommands: CUSTOM_COMMANDS,
    // just-bash's private-IP guard needs DNS resolution, which a browser cannot do, so it would deny
    // every URL; the browser's own fetch policy (CORS, Private Network Access) is the boundary here.
    network: { dangerouslyAllowFullInternetAccess: true, denyPrivateRanges: false },
    executionLimits: { maxCommandCount: 100_000, maxLoopIterations: 1_000_000, maxCallDepth: 200 },
    processInfo: { pid: 1, ppid: 0, uid: 1000, gid: 1000 },
  })
}
