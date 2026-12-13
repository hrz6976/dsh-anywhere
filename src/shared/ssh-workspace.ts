// DSH indexes workspaces by canonical directory. These empty paths carry no remote files.
export const sshRoot = '/root/.dsh/ssh-workspaces/'
export const isSshWorkspace = (path?: string) => !!path?.startsWith(sshRoot)
