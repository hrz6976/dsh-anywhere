import { defineTool } from '@deepseek-ai/dsh-tools'
import { execute } from '@dsh-browser/ssh-tool'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'

export const name = 'dsh-browser-workspace'
export const inject = ['systemPrompt', 'tools']

export function apply(ctx: Context, config: { ssh?: boolean } = {}): void {
  if (config.ssh) {
    ctx.tools.register(defineTool({
      name: 'ssh_exec',
      host: 'independent',
      description: 'Execute one noninteractive shell command in the pinned SSH workspace. Returns stdout, stderr and exit status.',
      parameters: { command: { type: 'string', required: true, description: 'Shell command to review and execute' } },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      presentCall: args => ({ card: 'generic', kind: 'other', title: 'SSH', rawInput: args.command }),
      async execute(args, exec) {
        if (!exec.agent) throw new Error('SSH requires a session')
        const result = await execute(exec.agent.id, args.command, exec.signal)
        return JSON.stringify(result)
      },
    }))
    return
  }
  ctx.systemPrompt.section({
    name: 'browser:attachments',
    order: ctx.systemPrompt.getSectionOrder('DELIVERABLE_FILE_REFERENCES'),
    text: 'Uploaded attachments already use browser storage quota. Read them directly at the supplied paths. '
      + 'Copies consume additional quota. Write derived outputs directly to their destination.',
  })
}
