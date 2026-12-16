import { Buffer } from 'node:buffer'
import { Duplex, PassThrough } from 'node:stream'
import { spawnPtc } from '@dsh-browser/vm-bridge'
import type { ConfinedArgv, SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'

export const ptcExecutable = '/opt/dsh/bin/edge-ptc'
const sandboxedPtc = '/opt/dsh/bin/edge-ptc-confined'
const policies = new WeakMap<readonly string[], SandboxPolicy>()

// Keep the policy in the Host. A copied or stale confined command cannot lose its
// restrictions and accidentally turn into a full-access invocation.
export function confinePtc(args: readonly string[], policy: SandboxPolicy): ConfinedArgv {
  const argv = [sandboxedPtc, ...args.slice(1)]
  policies.set(argv, policy)
  return { argv, enforcement: 'full', denialSignatures: ['permission denied', 'read-only file system', 'operation not permitted'] }
}

export function launchPtc(spec: SubprocessSpawnSpec): SubprocessHandle | undefined {
  const command = spec.argv[0]
  if (command !== ptcExecutable && command !== sandboxedPtc) return
  if (spec.stdio.control !== 'pipe' || spec.argv.at(-2) !== '/workspace/ptc.mjs') throw Error('Invalid PTC bootstrap')
  const policy = policies.get(spec.argv)
  if (command === sandboxedPtc && !policy) throw Error('Missing PTC file policy')
  policies.delete(spec.argv)
  const writable = policy?.mode === 'workspace-write'
  const roots = policy ? [
    { path: policy.workspaceRoot, writable },
    ...writable ? (policy.additionalWritableRoots ?? []).filter(path => path !== '/mnt').map(path => ({ path, writable })) : [],
  ] : [{ path: '/workspaces', writable: true }, { path: '/root', writable: true }]
  const process = spawnPtc(spec.argv.slice(1), spec.cwd, roots)
  const input = process.stdin.getWriter()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const control = new Duplex({
    read() {},
    write(chunk, _encoding, done) { void input.write(chunk).then(() => done(), done) },
  })
  let stopping = false
  function terminate() {
    if (stopping) return
    stopping = true
    process.kill('SIGTERM')
  }
  const drain = async (stream: ReadableStream<Uint8Array>, target: Duplex) => {
    const reader = stream.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!target.destroyed) target.push(Buffer.from(value))
      }
    } finally {
      reader.releaseLock()
      target.push(null)
    }
  }
  const done = Promise.all([process.ended, drain(process.stdout, control), drain(process.stderr, stderr)])
    .then(([exit]) => exit.type === 'exit'
      ? { exitCode: exit.code, signal: null }
      : { exitCode: null, signal: 'SIGTERM' as const })
    .finally(() => { stdout.end() })
  return {
    control, stdout, stderr, done, terminate, collected: {},
    async waitForExit() { await done.catch(() => {}); return true },
  }
}
