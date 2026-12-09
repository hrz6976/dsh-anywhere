import { describe, expect, it, vi } from 'vitest'
import { SshHostLink, type SshHostLinkEvent } from '../../src/remote/ssh-link.ts'
import type { RemoteSshWorkerClient } from '../../src/worker/remote/client.ts'
import type { TailscaleWorkerClient } from '../../src/worker/tailscale/client.ts'
import type { RemoteHostConfig } from '../../src/remote/types.ts'
import type { TailscaleStatus } from '../../src/worker/tailscale/protocol.ts'

function runningStatus(): TailscaleStatus {
  return {
    phase: 'running',
    ipnState: 'Running',
    netMap: null,
    authUrl: null,
    config: {},
    error: null,
  }
}

const managedHost: RemoteHostConfig = {
  id: 'box-1',
  label: 'Dev Box',
  transport: 'tailscale',
  host: 'devbox.tail.ts.net',
  port: 22,
  username: 'alice',
  authMethod: 'tailscale',
  mode: 'managed',
}

describe('SshHostLink', () => {
  it('connects, detects 2 missed pings, reconnects with kick(), and rebinds cleanly', async () => {
    let pingFn: () => Promise<boolean> = async () => true
    let intervalCb: (() => void) | null = null
    let timeoutCb: (() => void) | null = null
    let sessionCounter = 10

    const mockTs = {
      getStatus: vi.fn(async () => runningStatus()),
      start: vi.fn(async () => runningStatus()),
      login: vi.fn(async () => ({ ok: true as const })),
      onEvent: vi.fn(() => () => {}),
    } as unknown as TailscaleWorkerClient

    const mockRemote = {
      sshConnect: vi.fn(async () => ({
        connId: 1,
        hostKeyType: 'ssh-ed25519',
        hostKeyFingerprint: 'SHA256:auditfp',
      })),
      sshExec: vi.fn(async () => ({
        stdout: 'DSHAPP alive 42\nDSHAPP samecmd\nDSHAPP url http://127.0.0.1:41234/?token=tokA\n',
        stderr: '',
        exitCode: 0,
      })),
      sshPing: vi.fn(async () => await pingFn()),
      sshOpenHttpSession: vi.fn(async () => ({ sessionId: ++sessionCounter })),
      sshClose: vi.fn(async () => ({ closed: true as const })),
    } as unknown as RemoteSshWorkerClient

    const timers = {
      setInterval: vi.fn((fn: () => void) => { intervalCb = fn; return 1 as unknown as ReturnType<typeof setInterval> }),
      clearInterval: vi.fn(() => { intervalCb = null }),
      setTimeout: vi.fn((fn: () => void) => { timeoutCb = fn; return 2 as unknown as ReturnType<typeof setTimeout> }),
      clearTimeout: vi.fn(() => { timeoutCb = null }),
    }

    const onHostKeyPinned = vi.fn(async () => {})
    const link = new SshHostLink({
      remote: mockRemote,
      ts: mockTs,
      host: managedHost,
      transport: 'tailscale',
      onHostKeyPinned,
      timers,
    })
    const events: SshHostLinkEvent[] = []
    link.onEvent((e) => { events.push(e) })

    const first = await link.open()
    expect(first.sessionId).toBe(11)
    expect(first.endpoint.port).toBe(41234)
    expect(link.status.phase).toBe('connected')
    expect(link.status.hostKeyFingerprint).toBe('SHA256:auditfp')
    expect(onHostKeyPinned).toHaveBeenCalledWith('ssh-ed25519', 'SHA256:auditfp')

    // Trigger 2 missed keepalive pings -> enters reconnecting.
    pingFn = async () => { throw new Error('timeout') }
    intervalCb!()
    await new Promise(r => setTimeout(r, 5))
    expect(link.status.phase).toBe('connected')

    intervalCb!()
    await new Promise(r => setTimeout(r, 15))
    expect(link.status.phase).toBe('reconnecting')
    expect(timeoutCb).not.toBeNull()

    // Restore ping and kick() immediately -> same port & token -> session-rebound!
    pingFn = async () => true
    link.kick()
    await new Promise(r => setTimeout(r, 20))
    expect(link.status.phase).toBe('connected')
    expect(link.sessionId).toBe(12)
    expect(events.some(e => e.type === 'session-rebound' && e.sessionId === 12)).toBe(true)

    await link.close()
  })

  it('supports attachOnly mode over Wisp without touching Tailscale or running remote shell commands', async () => {
    const attachHost: RemoteHostConfig = {
      ...managedHost,
      transport: 'wisp',
      host: 'ssh.example.com',
      authMethod: 'password',
      mode: 'attachOnly',
      remotePort: 3080,
    }
    const sshExec = vi.fn()
    const sshConnect = vi.fn(async () => ({ connId: 7, hostKeyType: 'ssh-ed25519', hostKeyFingerprint: 'SHA256:fp' }))
    const mockRemote = {
      sshConnect,
      sshExec,
      sshPing: vi.fn(async () => true),
      sshOpenHttpSession: vi.fn(async () => ({ sessionId: 99 })),
      sshClose: vi.fn(async () => ({ closed: true as const })),
    } as unknown as RemoteSshWorkerClient

    const link = new SshHostLink({
      remote: mockRemote,
      host: attachHost,
      transport: 'wisp',
      wispUrl: 'wss://wisp.example/wisp/',
      loadSecret: async () => ({ password: 'pw', attachToken: 'manual-token' }),
    })
    const opened = await link.open()
    expect(opened.sessionId).toBe(99)
    expect(opened.endpoint.port).toBe(3080)
    expect(opened.endpoint.token).toBe('manual-token')
    expect(sshConnect).toHaveBeenCalledWith(expect.objectContaining({
      transport: 'wisp',
      wispUrl: 'wss://wisp.example/wisp/',
      password: 'pw',
    }))
    expect(sshExec).not.toHaveBeenCalled()
    await link.close()
  })
})
