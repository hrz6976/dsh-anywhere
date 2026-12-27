// DSH indexes workspaces by canonical directory. These empty paths carry no remote files.
export const sshRoot = '/root/.dsh/ssh-workspaces/'
export const isSshWorkspace = (path?: string) => !!path?.startsWith(sshRoot)

export function quote(value: string): string {
  if (value.includes('\0')) throw new Error('NUL is not supported by the shell')
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

// sshd passes the command to the account's login shell. Keep POSIX syntax and
// globs inside sh, and escape both ' and \ outside single quotes for fish too.
export function sshScript(script: string): string {
  if (script.includes('\0')) throw new Error('NUL is not supported by the shell')
  return "exec /bin/sh -c '" + script.replace(/['\\]/g, "'\\$&'") + "'"
}

// The SSH connection starts in the verified physical directory. Resolve grants there:
// Harness's local workspace path and additional writable roots belong to the browser.
export function sshCommand(command: string, mode: 'read-only' | 'workspace-write' | 'danger-full-access'): string {
  if (mode === 'danger-full-access') return command
  if (mode !== 'workspace-write' && mode !== 'read-only') throw new Error('Unknown SSH sandbox mode')
  const writable = mode === 'workspace-write'
  const mounts = writable ? ' --tmpfs /tmp --bind "$PWD" "$PWD"' : ''
  const grants = writable ? ' (subpath (param "WORKSPACE")) (subpath "/private/tmp")' : ''
  // Pass the entire command (including any workdir change or redirections) as one
  // argument to the confined shell. A missing or failed runner must stop execution.
  return `set -- /bin/sh -c ${quote(command)}
if [ -x /usr/bin/sandbox-exec ]; then
  exec /usr/bin/sandbox-exec -D "WORKSPACE=$PWD" -p '(version 1)(allow default)(deny file-write*)(allow file-write* (literal "/dev/null")${grants})' "$@"
fi
if ! command -v bwrap >/dev/null 2>&1; then
  echo 'SSH: ${mode} requires bwrap on Linux or sandbox-exec on macOS. Command not run.' >&2
  exit 126
fi
exec bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc --die-with-parent${mounts} --chdir "$PWD" -- "$@"`
}
