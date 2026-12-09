import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import {
  parseLaunchUrl,
  parseProbe,
  parseStart,
  RemoteDshBootstrap,
  remotePathExpr,
  SharedInstanceConflictError,
  shQuote,
  type RemoteShellRunner,
} from '../../src/remote/bootstrap.ts'

const execFileAsync = promisify(execFile)

describe('remote bootstrap helpers & parsers', () => {
  it('quotes shell args, expands ~ paths, and parses launch URLs', () => {
    expect(shQuote("it's ok")).toBe(`'it'\\''s ok'`)
    expect(remotePathExpr('~')).toBe('"$HOME"')
    expect(remotePathExpr('~/work/repo')).toBe(`"$HOME/"'work/repo'`)
    expect(remotePathExpr('/srv/app')).toBe(`'/srv/app'`)

    expect(parseLaunchUrl('dsh web: http://127.0.0.1:43210/?token=abc123')).toEqual({
      port: 43210,
      token: 'abc123',
    })
    expect(parseLaunchUrl('no url here')).toBeNull()
  })

  it('parses probe output for reusable vs conflicting instances', () => {
    const reusable = parseProbe([
      'banner noise',
      'DSHAPP home /home/alice',
      'DSHAPP alive 1234',
      'DSHAPP samecmd',
      'DSHAPP url dsh web: http://127.0.0.1:41000/?token=tok1',
    ].join('\n'))
    expect(reusable.reusable).toBe(true)
    expect(reusable.pid).toBe(1234)
    expect(reusable.home).toBe('/home/alice')

    const mismatch = parseProbe('DSHAPP alive 1234\nDSHAPP url http://127.0.0.1:41000/?token=tok1\n')
    expect(mismatch.pid).toBe(1234)
    expect(mismatch.sameCommand).toBe(false)
    expect(mismatch.reusable).toBe(false)
  })

  it('parses start errors cleanly (shared, nodsh, exited, timeout)', () => {
    expect(() => parseStart({ stdout: 'DSHAPP shared\n', stderr: '', exitCode: 73 })).toThrow(SharedInstanceConflictError)
    expect(() => parseStart({ stdout: 'DSHAPP nodsh\n', stderr: '', exitCode: 127 })).toThrow(/Could not find `dsh`/)
    expect(() => parseStart({ stdout: 'DSHAPP exited\nDSHAPP log boom\n', stderr: '', exitCode: 1 })).toThrow(/boom/)
    expect(() => parseStart({ stdout: 'DSHAPP timeout\n', stderr: '', exitCode: 1 })).toThrow(/Timed out/)
  })

  it('refuses to silently replace a conflicting managed instance until forceRestart=true', async () => {
    const exec = vi.fn()
      .mockResolvedValueOnce({ stdout: 'DSHAPP alive 999\n', stderr: '', exitCode: 0 })
      .mockResolvedValueOnce({
        stdout: 'DSHAPP home /home/alice\nDSHAPP started 1001\nDSHAPP url http://127.0.0.1:42000/?token=fresh\n',
        stderr: '',
        exitCode: 0,
      })

    const runner: RemoteShellRunner = { exec }
    const bs = new RemoteDshBootstrap(runner)
    await expect(bs.ensureRunning()).rejects.toThrow(SharedInstanceConflictError)
    expect(exec).toHaveBeenCalledTimes(1)

    const ep = await bs.ensureRunning({ forceRestart: true })
    expect(ep.port).toBe(42000)
    expect(ep.token).toBe('fresh')
    expect(ep.pid).toBe(1001)
    expect(ep.reused).toBe(false)
  })

  it('starts, reuses, and stops a fake dsh web process against real local /bin/sh', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-remote-bs-'))
    const binDir = join(fakeHome, '.local/bin')
    const fakeDsh = join(fakeHome, 'fake-dsh.sh')
    writeFileSync(fakeDsh, `#!/bin/sh
echo "dsh web: http://127.0.0.1:45678/?token=localsh_tok"
exec sleep 30
`)
    chmodSync(fakeDsh, 0o755)

    const localShell: RemoteShellRunner = {
      async exec(command, timeoutMs) {
        try {
          const { stdout, stderr } = await execFileAsync('/bin/sh', ['-c', command], {
            timeout: timeoutMs ?? 15_000,
            env: { ...process.env, HOME: fakeHome, PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}` },
          })
          return { stdout, stderr, exitCode: 0 }
        } catch (err: unknown) {
          const e = err as { stdout?: string; stderr?: string; code?: number }
          return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', exitCode: typeof e.code === 'number' ? e.code : 1 }
        }
      },
    }

    const bs = new RemoteDshBootstrap(localShell, {
      launchCommand: fakeDsh,
      startTimeoutSeconds: 10,
    })

    try {
      const first = await bs.ensureRunning()
      expect(first.port).toBe(45678)
      expect(first.token).toBe('localsh_tok')
      expect(first.reused).toBe(false)
      expect(first.pid).toBeGreaterThan(0)

      const second = await bs.ensureRunning()
      expect(second.reused).toBe(true)
      expect(second.port).toBe(45678)
      expect(second.token).toBe('localsh_tok')
      expect(second.pid).toBe(first.pid)
    } finally {
      await bs.stop().catch(() => {})
      rmSync(fakeHome, { recursive: true, force: true })
    }
  })
})
