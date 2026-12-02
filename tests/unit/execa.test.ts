import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Subprocess as UnkernelSubprocess } from 'unkernel/web'
import { createExeca, type VmProvider } from '../../src/worker/execa.ts'

const encoder = new TextEncoder()

interface FakeSpawnBehavior {
  readonly stdoutChunks?: readonly (string | Uint8Array)[]
  readonly stderrChunks?: readonly (string | Uint8Array)[]
  readonly exitCode?: number
  readonly signal?: number
  readonly delayMs?: number
  readonly hangUntilKilled?: boolean
  readonly throwError?: Error
}

function streamOf(chunks: readonly (string | Uint8Array)[], hang?: Promise<void>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const c of chunks) {
        controller.enqueue(typeof c === 'string' ? encoder.encode(c) : c)
      }
      if (hang !== undefined) await hang
      controller.close()
    },
  })
}

function makeFakeVm(handler: (file: string, args: string[], opts: Record<string, unknown>) => FakeSpawnBehavior) {
  const calls: Array<{ file: string; args: string[]; opts: Record<string, unknown>; stdin: Uint8Array[]; killedWith: string[] }> = []

  const getVm: VmProvider = async () => ({
    kernel: {
      async spawn(file: string, args: string[], opts: Record<string, unknown>) {
        const record = { file, args, opts, stdin: [] as Uint8Array[], killedWith: [] as string[] }
        calls.push(record)
        const behavior = handler(file, args, opts)
        if (behavior.throwError !== undefined) throw behavior.throwError

        let resolveKilled!: () => void
        const killedPromise = new Promise<void>((r) => { resolveKilled = r })
        let resolveEnded!: (val: { type: 'exit'; code: number } | { type: 'signal'; signal: number }) => void
        const ended = new Promise<{ type: 'exit'; code: number } | { type: 'signal'; signal: number }>((r) => {
          resolveEnded = r
        })

        const finish = () => {
          if (behavior.signal !== undefined) resolveEnded({ type: 'signal', signal: behavior.signal })
          else resolveEnded({ type: 'exit', code: behavior.exitCode ?? 0 })
        }

        if (!behavior.hangUntilKilled) {
          if (behavior.delayMs !== undefined) setTimeout(finish, behavior.delayMs)
          else finish()
        }

        const proc = {
          stdin: new WritableStream<Uint8Array>({
            write(chunk) { record.stdin.push(chunk) },
          }),
          stdout: streamOf(behavior.stdoutChunks ?? [], behavior.hangUntilKilled ? killedPromise : undefined),
          stderr: streamOf(behavior.stderrChunks ?? [], behavior.hangUntilKilled ? killedPromise : undefined),
          ended,
          kill(sig = 'SIGTERM') {
            record.killedWith.push(sig)
            resolveKilled()
            resolveEnded({ type: 'signal', signal: sig === 'SIGKILL' ? 9 : 15 })
          },
        } as unknown as UnkernelSubprocess

        return proc
      },
    } as never,
  })

  return { getVm, calls }
}

describe('worker execa shim', () => {
  it('captures stdout/stderr, strips final newline by default, and writes input to stdin', async () => {
    const { getVm, calls } = makeFakeVm(() => ({
      stdoutChunks: ['hello ', 'world\n'],
      stderrChunks: ['warn\n'],
      exitCode: 0,
    }))
    const execa = createExeca(getVm)

    const result = await execa('git', ['status'], { cwd: '/workspaces/default', input: 'abc' })
    expect(result.exitCode).toBe(0)
    expect(result.failed).toBe(false)
    expect(result.stdout).toBe('hello world')
    expect(result.stderr).toBe('warn')
    expect(calls[0]!.file).toBe('git')
    expect(calls[0]!.args).toEqual(['status'])
    expect(calls[0]!.opts.cwd).toBe('/workspaces/default')
    expect(Buffer.concat(calls[0]!.stdin).toString('utf8')).toBe('abc')
  })

  it('supports encoding: buffer and stripFinalNewline: false', async () => {
    const { getVm } = makeFakeVm(() => ({
      stdoutChunks: [new Uint8Array([1, 2, 10])],
      exitCode: 0,
    }))
    const execa = createExeca(getVm)

    const bufResult = await execa('git', ['cat-file'], { encoding: 'buffer', stripFinalNewline: false })
    expect(bufResult.stdout).toBeInstanceOf(Uint8Array)
    expect([...bufResult.stdout]).toEqual([1, 2, 10])

    const textResult = await execa('git', ['cat-file'], { stripFinalNewline: false })
    expect(textResult.stdout).toBe('\u0001\u0002\n')
  })

  it('respects reject: false vs reject: true on non-zero exit', async () => {
    const { getVm } = makeFakeVm(() => ({
      stderrChunks: ['fatal: bad revision\n'],
      exitCode: 128,
    }))
    const execa = createExeca(getVm)

    const res = await execa('git', ['rev-parse', 'nope'], { reject: false })
    expect(res.failed).toBe(true)
    expect(res.exitCode).toBe(128)
    expect(res.stderr).toBe('fatal: bad revision')
    expect(res.shortMessage).toContain('exit code 128')

    await expect(execa('git', ['rev-parse', 'nope'])).rejects.toMatchObject({
      failed: true,
      exitCode: 128,
      stderr: 'fatal: bad revision',
    })
  })

  it('enforces maxBuffer and kills the guest process', async () => {
    const { getVm, calls } = makeFakeVm(() => ({
      stdoutChunks: ['123456', '7890'],
      exitCode: 0,
    }))
    const execa = createExeca(getVm)

    const res = await execa('git', ['log'], { maxBuffer: { stdout: 5 }, reject: false, killSignal: 'SIGKILL' })
    expect(res.failed).toBe(true)
    expect(res.isMaxBuffer).toBe(true)
    expect(res.stdout).toBe('12345')
    expect(calls[0]!.killedWith).toContain('SIGKILL')
  })

  it('supports timeout and cancelSignal', async () => {
    const { getVm, calls } = makeFakeVm(() => ({ hangUntilKilled: true }))
    const execa = createExeca(getVm)

    const timed = await execa('git', ['ls-remote'], { timeout: 25, reject: false, killSignal: 'SIGKILL' })
    expect(timed.failed).toBe(true)
    expect(timed.timedOut).toBe(true)
    expect(calls[0]!.killedWith).toContain('SIGKILL')

    const controller = new AbortController()
    const pending = execa('git', ['ls-remote'], { cancelSignal: controller.signal, reject: false })
    setTimeout(() => controller.abort(), 15)
    const canceled = await pending
    expect(canceled.failed).toBe(true)
    expect(canceled.isCanceled).toBe(true)
  })

  it('handles already-aborted cancelSignal without spawning', async () => {
    const { getVm, calls } = makeFakeVm(() => ({ exitCode: 0 }))
    const execa = createExeca(getVm)
    const controller = new AbortController()
    controller.abort()

    const res = await execa('git', ['status'], { cancelSignal: controller.signal, reject: false })
    expect(res.failed).toBe(true)
    expect(res.isCanceled).toBe(true)
    expect(calls).toHaveLength(0)
  })

  it('redirects stderr to a file when { file, append } is given', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-execa-test-'))
    const logPath = join(dir, 'git.log')
    try {
      const { getVm } = makeFakeVm(() => ({
        stderrChunks: ['line 1\n', 'line 2\n'],
        exitCode: 1,
      }))
      const execa = createExeca(getVm)

      const res = await execa('git', ['ls-remote'], {
        stdout: 'ignore',
        stderr: { file: logPath, append: true },
        buffer: false,
        reject: false,
      })
      expect(res.failed).toBe(true)
      expect(res.stderr).toBe('')
      expect(readFileSync(logPath, 'utf8')).toBe('line 1\nline 2\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('maps missing executables to ENOENT with exitCode: undefined', async () => {
    const { getVm } = makeFakeVm(() => ({
      throwError: Object.assign(new Error('spawn pnpm ENOENT'), { code: 'ENOENT' }),
    }))
    const execa = createExeca(getVm)

    const res = await execa('pnpm', ['--version'], { reject: false })
    expect(res.failed).toBe(true)
    expect(res.exitCode).toBeUndefined()
    expect(res.code).toBe('ENOENT')
    expect(res.shortMessage).toContain('ENOENT')
  })

  it('exposes streaming stdout and nodeChildProcess exit event', async () => {
    const { getVm } = makeFakeVm(() => ({
      stdoutChunks: ['chunk-1', 'chunk-2'],
      exitCode: 0,
    }))
    const execa = createExeca(getVm)

    const child = execa('git', ['status'], { buffer: false, reject: false })
    const onExit = vi.fn()
    child.nodeChildProcess.on('exit', onExit)

    const chunks: string[] = []
    for await (const chunk of child.stdout!) {
      chunks.push(Buffer.from(chunk).toString('utf8'))
    }
    const res = await child
    expect(res.exitCode).toBe(0)
    expect(chunks.join('')).toBe('chunk-1chunk-2')
    expect(onExit).toHaveBeenCalledWith(0, null)
  })
})
