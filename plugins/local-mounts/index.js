import { listLocalMounts } from '@dsh-browser/vm-bridge'

export const inject = ['systemPrompt']

export function apply(ctx) {
  ctx.systemPrompt.context({
    name: 'browser:local-folders',
    order: ctx.systemPrompt.getContextOrder('WORKING_DIRECTORY') + 1,
    text: ({ agent }) => {
      if (!agent || agent.session.header.cwd?.startsWith('/root/.dsh/ssh-workspaces/')) return ''
      const mounts = listLocalMounts()
      if (!mounts.length) return ''
      const paths = mounts.map(m => m.path + (m.writable ? ' (read/write)' : ' (read only)'))
      return 'Local folders shared across browser workspaces. Changes affect files on the user’s computer. '
        + 'Use bash or file tools, not Node.js. ' + paths.join(', ')
    },
  })
}
