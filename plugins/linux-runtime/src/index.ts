/**
 * `@dsh-browser/linux-runtime`: Cordis plugin providing `ctx.fs`, `ctx.subprocess`, and
 * `ctx.sandbox` backed by `unkernel` + `dsh-fsd`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { LinuxFileSystem, type LinuxFsConfig } from './fs.ts'
import { LinuxSandboxProvider } from './sandbox.ts'
import { LinuxSubprocessRuntime } from './subprocess.ts'

export const name = 'dsh-browser-linux-runtime'
export { LinuxFileSystem, LinuxSandboxProvider, LinuxSubprocessRuntime }
export type { LinuxFsConfig }

export function apply(ctx: Context, config: LinuxFsConfig = {}): void {
  ctx.plugin(LinuxFileSystem, config)
  ctx.plugin(LinuxSubprocessRuntime)
  ctx.plugin(LinuxSandboxProvider)
}
