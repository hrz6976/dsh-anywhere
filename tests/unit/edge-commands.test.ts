import { assertWritableGuestPath, grantCommandWrites } from '../../src/worker/vm/guest-paths.ts'
import { describe, expect, it } from 'vitest'
import { nodeMounts } from '../../src/worker/modules/edge/commands.ts'

function writable(env: Record<string, string>) {
  return nodeMounts(env).filter(root => root.writable).map(root => root.path).sort()
}

describe('kwbox Node write grants', () => {
  it('only authorizes the host-issued roots for the lifetime of the shell', () => {
    const grant = grantCommandWrites(['/workspaces/default', '/tmp', '/etc'])
    const env = { ...grant.env, DSH_SANDBOX_ROOTS: '/workspaces:/root' }
    try {
      expect(writable(env)).toEqual(['/tmp', '/workspaces/default'])
      expect(writable({ ...env, DSH_SANDBOX_MODE: 'read-only' })).toEqual([])
      expect(writable({ ...env, DSH_COMMAND_GRANT: 'forged' })).toEqual([])
    } finally {
      grant.release()
    }
    expect(writable(env)).toEqual([])
  })

  it('distinguishes a normal terminal, a read-only shell and an untrusted caller', () => {
    const terminal = grantCommandWrites()
    const readOnly = grantCommandWrites([])
    try {
      expect(writable(terminal.env)).toEqual(['/root', '/tmp', '/workspaces'])
      expect(writable({ ...readOnly.env, DSH_SANDBOX_MODE: 'workspace-write' })).toEqual([])
      expect(writable({})).toEqual([])
    } finally {
      terminal.release()
      readOnly.release()
    }
  })
})

it('keeps /mnt out of Edge and requires a live command grant for mounted outputs', () => {
  const grant = grantCommandWrites(['/mnt', '/workspaces/default'])
  const env = { ...grant.env, DSH_SANDBOX_ROOTS: '/mnt', DSH_SANDBOX_MODE: 'workspace-write' }
  const write = (vars: Record<string, string>) => assertWritableGuestPath('/mnt/docs/test.pdf', vars)
  try {
    expect(writable(env)).toEqual(['/workspaces/default'])
    expect(() => write(env)).not.toThrow()
    expect(() => write({ ...env, DSH_SANDBOX_MODE: 'read-only' })).toThrow('EROFS')
    expect(() => write({ ...env, DSH_COMMAND_GRANT: 'invalid' })).toThrow('EROFS')
    expect(() => assertWritableGuestPath('/mnt-other/test.pdf', env)).toThrow('not on a shared path')
  } finally { grant.release() }
  expect(() => write(env)).toThrow('EROFS')
})
