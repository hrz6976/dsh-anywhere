import type { Context } from '@deepseek-ai/cordis'
import { LinuxSandboxProvider } from './sandbox.ts'
import { LinuxSubprocessRuntime } from './subprocess.ts'

export const name = 'dsh-browser-linux-runtime'
export { LinuxSandboxProvider, LinuxSubprocessRuntime }

export function apply(ctx: Context): void {
  ctx.plugin(LinuxSubprocessRuntime)
  ctx.plugin(LinuxSandboxProvider)
}
