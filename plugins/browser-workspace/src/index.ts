import { defineTool, type ToolDefinition, type ParameterSchemaSpec, type InferArgs } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { sshFiles } from './ssh-files.ts'
import { execute } from '@dsh-browser/ssh-tool'
import type { Context } from '@deepseek-ai/cordis'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-api-workspace-files'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { isSshWorkspace, quote, sshCommand } from '../../../src/shared/ssh-workspace.ts'

export const name = 'dsh-browser-workspace'
export const inject = ['systemPrompt', 'tools', 'sessionProjectionCache']

function remoteTool<const P extends ParameterSchemaSpec>(name: string, description: string, parameters: P,
  command: (args: InferArgs<P>) => string) {
  return defineTool({
    name, description, parameters, host: 'independent',
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    presentCall: args => ({ card: 'generic', kind: 'other', title: 'SSH · ' + name, rawInput: command(args) }),
    async execute(args, exec) {
      const session = exec.agent?.session
      const workspace = session?.header.cwd
      if (!session || !workspace || !isSshWorkspace(workspace)) throw new Error('SSH workspace required')
      const policy = exec.agent?.ctx.get('sandboxPolicy')
      if (!policy) throw new Error('SSH requires a session sandbox policy')
      const { mode } = policy.resolve({ session })
      const result = await execute(workspace, sshCommand(command(args), mode), exec.signal)
      if (result.exitCode) throw new Error(`Exit ${result.exitCode}\n${result.stdout}${result.stderr}`)
      return result.stdout + result.stderr
    },
  })
}

const file = { type: 'string', required: true, description: 'Remote path, relative to the chosen directory or absolute' } as const
const remote = [
  remoteTool('bash', 'Run one non-interactive command in the SSH workspace. Each call starts a fresh shell.', {
    command: { type: 'string', required: true, description: 'Shell command to execute' },
    workdir: { type: 'string', description: 'Optional remote working directory' },
  }, args => (args.workdir ? 'cd ' + quote(args.workdir) + ' || exit 1\n' : '') + args.command),
  remoteTool('read', 'Read lines of a remote text file.', {
    file_path: file, offset: { type: 'integer', description: 'First line (one-based)' },
    limit: { type: 'integer', description: 'Line count, at most 2000' },
  }, args => {
    const first = args.offset ?? 1
    const count = args.limit ?? 2000
    if (first < 1 || count < 1 || count > 2000) throw new Error('Invalid line range')
    return `sed -n '${first},${first + count - 1}p' < ${quote(args.file_path)}`
  }),
  remoteTool('write', 'Create or overwrite a remote text file.', {
    file_path: file, content: { type: 'string', required: true, description: 'Complete file content' },
  }, args => `printf '%s' ${quote(args.content)} > ${quote(args.file_path)}`),
]

// Resolve only tools contributed by this preset. Never expose the browser's
// filesystem, local process launcher or program runtime to an SSH workspace.
class SshTools extends NativeToolRegistry {
  private resolve(tool?: ToolDefinition) {
    if (!tool) return
    if (tool.host === 'independent') return tool
    return remote.find(entry => entry.name === tool.name)
  }
  override get(name: string, scope?: ScopeKey) {
    return this.resolve(super.get(name, scope))
  }
  override getAll(scope?: ScopeKey) {
    return super.getAll(scope).map(tool => this.resolve(tool)).filter((tool): tool is ToolDefinition => !!tool)
  }
}

export function apply(ctx: Context): void {
  ctx.on('workspace-files/access', ({ roots }) => {
    const root = roots.find(binding => binding.host.kind === 'local' && isSshWorkspace(binding.rootDir))
    return root && sshFiles(root.rootDir, execute)
  })
  // A tab can close before the first periodic checkpoint. A stale blank row hides the saved conversation.
  ctx.on('session/event', (session, event) => {
    if (event.type === 'session/title' || (event.type === 'turn/start' && event.data.turn === 1)) {
      void ctx.sessionProjectionCache.write(session).catch(error => ctx.logger.warn('Could not save session list entry', error))
    }
  })
  ctx.on('agent/created', ({ agent }) => {
    if (isSshWorkspace(agent.session.header.cwd)) agent.ctx.tools.setRoot(new SshTools())
  })
  ctx.systemPrompt.section({
    name: 'browser:linux-packages',
    order: ctx.systemPrompt.getSectionOrder('TOOL_BASH'),
    text: ({ agent }) => !agent || isSshWorkspace(agent.session.header.cwd) || !ctx.tools.get('bash', agent) ? ''
      : 'The local VM runs Alpine Linux. Install system packages with `apk add <package>`. '
        + 'If workspace-write denies this command, request one-time approval to retry that exact command with '
        + 'sandbox_permissions="danger-full-access" and a justification. Python packages can use `pip install --user` outside a virtual environment.',
  })
  ctx.systemPrompt.section({
    name: 'browser:attachments',
    order: ctx.systemPrompt.getSectionOrder('DELIVERABLE_FILE_REFERENCES'),
    text: ({ agent }) => isSshWorkspace(agent?.session.header.cwd)
      ? 'Your workspace is on SSH. Use relative paths or pwd to discover the actual remote directory. '
        + 'Browser paths and attachments are unavailable. The session file policy applies to the remote directory. Use bash for edits, search and Git.'
      : 'Uploaded attachments already use browser storage quota. Read them directly at the supplied paths. '
        + 'Copies consume additional quota. Write derived outputs directly to their destination.',
  })
}
