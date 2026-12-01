import type { CommandsOption, WorkerKernel } from 'unkernel/web'
import type { PythonGroup, PythonPackages } from '../../../shared/protocol.ts'
import { DownloadProgressTracker, formatByteSize, readResponseBytes } from '../../vm/fetch-progress.ts'
import { createStderrProgressWriter } from '../../vm/guest-paths.ts'

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"

// Launchers run in the original process namespace. A tool first used inside bwrap
// therefore keeps its original cwd, pipes and filesystem restrictions.
export function pythonLaunchers(spec: PythonPackages): string {
  const lines = ['mkdir -p /data/dsh-tools /run/dsh-tools']
  for (const [group, pack] of Object.entries(spec.packs)) {
    lines.push('ln -sfn ' + quote('/data/dsh-tools/' + pack.sha256) + ' ' + quote('/run/dsh-tools/' + group))
  }
  const parents = new Set(spec.links.map(([, path]) => '/' + path.slice(0, path.lastIndexOf('/'))))
  lines.push('mkdir -p ' + [...parents].map(quote).join(' '))
  for (const [group, path] of spec.links) {
    const dst = '/' + path
    lines.push('ln -sfn ' + quote('/run/dsh-tools/' + group + '/' + path) + ' ' + quote(dst))
  }
  for (const group of Object.keys(spec.packs) as PythonGroup[]) {
    const launcher = '/run/dsh-tools/start-' + group
    const script = [
      '#!/bin/sh',
      '[ -d /run/dsh-tools/python ] || /run/kw/bin/dsh-prepare python || exit $?',
      ...(group === 'python' ? [] : [`[ -d /run/dsh-tools/${group} ] || /run/kw/bin/dsh-prepare ${group} || exit $?`]),
      'export PYTHONHOME=/usr',
      'exec /run/dsh-tools/' + group + '/usr/bin/"${0##*/}" "$@"',
    ].join('\n')
    lines.push("printf '%s\\n' " + quote(script) + ' > ' + launcher, 'chmod 755 ' + launcher)
    for (const [name, owner] of Object.entries(spec.commands)) {
      if (owner === group) lines.push('ln -sfn ' + launcher + ' ' + quote('/usr/bin/' + name))
    }
  }
  return lines.join('\n')
}

export function pythonCommands(spec: PythonPackages, urlFor: (path: string) => string, getKernel: () => Pick<WorkerKernel, 'exec'>): CommandsOption {
  const pending = new Map<PythonGroup, Promise<void>>()
  async function install(group: PythonGroup, log: (line: string) => void) {
    const pack = spec.packs[group]
    const installed = await getKernel().exec('test', ['-d', '/run/dsh-tools/' + group], { user: 'root' })
    if (installed.exitCode === 0) return
    const label = group === 'python' ? 'Python runtime' : group === 'packages' ? 'Python packages' : 'PDF tools and fonts'
    const tracker = new DownloadProgressTracker('[dsh]', label, log)
    tracker.start()
    const response = await fetch(urlFor(pack.url), { cache: 'force-cache' })
    if (!response.ok) throw new Error(`${label}: HTTP ${response.status}`)
    const bytes = await readResponseBytes(response, tracker, pack.bytes)
    if (bytes.length !== pack.bytes) throw new Error(`${label}: incomplete download`)
    const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
    const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
    if (hex !== pack.sha256) throw new Error(`${label}: checksum mismatch`)
    const size = formatByteSize(pack.bytes)
    log(`Downloaded ${label}: ${size} / ${size}. Installing…`)
    const result = await getKernel().exec('/bin/sh', ['-euc', [
      'cd /data/dsh-tools',
      'test ! -d "$1" || exit 0',
      'stage=".$1.partial"',
      'rm -rf "$stage" && mkdir "$stage"',
      'trap \'rm -rf "$stage"\' EXIT',
      'tar -xz -C "$stage"',
      'mv "$stage" "$1"',
    ].join('\n'), 'install', pack.sha256], { user: 'root', input: bytes, timeout: 180_000 })
    if (result.exitCode !== 0) throw new Error(`${label}: ${result.stderr}`)
  }
  return { 'dsh-prepare': async ctx => {
    const group = ctx.args[0]
    if (group !== 'python' && group !== 'packages' && group !== 'documents') return 2
    const progress = createStderrProgressWriter(ctx.stderr)
    try {
      let task = pending.get(group)
      if (!task) {
        task = install(group, progress.write).finally(() => pending.delete(group))
        pending.set(group, task)
      }
      await task
      return 0
    } catch (error) {
      progress.write(String(error))
      return 1
    } finally {
      await progress.flush()
    }
  } }
}
