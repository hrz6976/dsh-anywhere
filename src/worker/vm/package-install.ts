import type { CommandsOption, WorkerKernel } from 'unkernel/web'
import type { ToolPackages } from '../../shared/protocol.ts'
import { DownloadProgressTracker, formatByteSize, readResponseBytes } from './fetch-progress.ts'
import { createStderrProgressWriter } from './guest-paths.ts'

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"

// Launchers run in the original process namespace. A tool first used inside bwrap
// therefore keeps its original cwd, pipes and filesystem restrictions.
export function packageLaunchers(packages: ToolPackages): string {
  const launcher = '/run/dsh-tools/launch'
  const lines = ['mkdir -p /data/dsh-tools /run/dsh-tools']
  const parents = new Set(Object.values(packages).flatMap(pkg => pkg.links.map(path => '/' + path.slice(0, path.lastIndexOf('/')))))
  if (parents.size) lines.push('mkdir -p ' + [...parents].map(quote).join(' '))
  const cases: string[] = []
  for (const [name, pkg] of Object.entries(packages)) {
    const root = '/run/dsh-tools/' + name
    lines.push('ln -sfn ' + quote('/data/dsh-tools/' + pkg.sha256) + ' ' + quote(root))
    for (const path of pkg.links) {
      lines.push('ln -sfn ' + quote(root + '/' + path) + ' ' + quote('/' + path))
    }
    if (pkg.commands.length) cases.push(pkg.commands.map(quote).join('|') + ') pkg=' + quote(name) + ' ;;')
    for (const cmd of pkg.commands) lines.push('ln -sfn ' + launcher + ' ' + quote('/usr/bin/' + cmd))
  }
  // The base archive also supplies shared libraries used by native tools.
  const script = [
    '#!/bin/sh', 'set -e', 'cmd=${0##*/}', 'case "$cmd" in', ...cases, '*) exit 127 ;;', 'esac',
    '[ -d /run/dsh-tools/python ] || /run/kw/bin/dsh-prepare python',
    '[ -d "/run/dsh-tools/$pkg" ] || /run/kw/bin/dsh-prepare "$pkg"',
    'case "$cmd" in pdftoppm|pdftocairo|pdftops|pdftohtml|pdftotext|fc-*)',
    '  [ -d /run/dsh-tools/fonts ] || /run/kw/bin/dsh-prepare fonts ;;',
    'esac',
    'export PYTHONHOME=/usr',
    'export PYTHONPATH="/run/dsh-tools/site${PYTHONPATH:+:$PYTHONPATH}"',
    'exec "/run/dsh-tools/$pkg/usr/bin/$cmd" "$@"',
  ].join('\n')
  lines.push("printf '%s\n' " + quote(script) + ' > ' + launcher, 'chmod 755 ' + launcher)
  return lines.join('\n')
}

export function packageCommands(packages: ToolPackages, urlFor: (path: string) => string, getKernel: () => Pick<WorkerKernel, 'exec'>): CommandsOption {
  const pending = new Map<string, Promise<void>>()
  async function install(group: string, log: (line: string) => void) {
    const pack = packages[group]
    const installed = await getKernel().exec('test', ['-d', '/run/dsh-tools/' + group], { user: 'root' })
    if (installed.exitCode === 0) return
    const label = group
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
      'tar -xzf - -C "$stage"',
      'mv "$stage" "$1"',
    ].join('\n'), 'install', pack.sha256], { user: 'root', input: bytes, timeout: 180_000 })
    if (result.exitCode !== 0) throw new Error(`${label}: ${result.stderr}`)
  }
  return { 'dsh-prepare': async ctx => {
    const group = ctx.args[0]
    if (!group || !Object.hasOwn(packages, group)) return 2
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
