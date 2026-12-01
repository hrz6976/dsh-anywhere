import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'

export const name = 'dsh-browser-workspace'
export const inject = ['systemPrompt']

export function apply(ctx: Context): void {
  ctx.systemPrompt.section({
    name: 'browser:attachments',
    order: ctx.systemPrompt.getSectionOrder('DELIVERABLE_FILE_REFERENCES'),
    text: 'Browser disk space is limited. Read uploaded attachments directly from their supplied read-only paths. '
      + 'Avoid copying them into the workspace or temporary storage. Write derived outputs directly to their destination.',
  })
}
