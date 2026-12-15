import { describe, expect, it } from 'vitest'
import { grantNodeWrites, nodeMounts } from '../../src/worker/modules/edge/commands.ts'

function writable(env: Record<string, string>) {
  return nodeMounts(env).filter(root => root.writable).map(root => root.path).sort()
}

describe('kwbox Node write grants', () => {
  it('only authorizes the host-issued roots for the lifetime of the shell', () => {
    const grant = grantNodeWrites(['/workspaces/default', '/tmp', '/etc'])
    const env = { ...grant.env, DSH_SANDBOX_ROOTS: '/workspaces:/root' }
    try {
      expect(writable(env)).toEqual(['/tmp', '/workspaces/default'])
      expect(writable({ ...env, DSH_SANDBOX_MODE: 'read-only' })).toEqual([])
      expect(writable({ ...env, DSH_NODE_GRANT: 'forged' })).toEqual([])
    } finally {
      grant.release()
    }
    expect(writable(env)).toEqual([])
  })

  it('distinguishes a normal terminal, a read-only shell and an untrusted caller', () => {
    const terminal = grantNodeWrites()
    const readOnly = grantNodeWrites([])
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
