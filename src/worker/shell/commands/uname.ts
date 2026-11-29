/**
 * `uname` custom command for the browser shell.
 *
 * `just-bash` does not ship `uname`; providing one lets environment-probing scripts work and
 * clearly signals to agents that they are running inside an emulated browser shell.
 */
import { defineCommand } from 'just-bash/browser'

const FIELDS = {
  s: 'Linux',
  n: 'dsh-browser',
  r: '0.0.0-just-bash',
  v: '#1 Emulated Browser Shell (just-bash; no native binaries)',
  m: 'js',
  p: 'unknown',
  i: 'browser',
  o: 'Browser/just-bash',
} as const

type Flag = keyof typeof FIELDS
const ORDER: readonly Flag[] = ['s', 'n', 'r', 'v', 'm', 'p', 'i', 'o']
const ALL: readonly Flag[] = ['s', 'n', 'r', 'v', 'm', 'o']

const LONG_FLAGS: Record<string, Flag | 'a'> = {
  '--all': 'a',
  '--kernel-name': 's',
  '--nodename': 'n',
  '--kernel-release': 'r',
  '--kernel-version': 'v',
  '--machine': 'm',
  '--processor': 'p',
  '--hardware-platform': 'i',
  '--operating-system': 'o',
}

export const unameCommand = defineCommand('uname', async (args) => {
  const selected = new Set<Flag>()
  for (const arg of args) {
    if (arg === '--help') {
      return { stdout: 'Usage: uname [-asnrvmpio]\nPrint emulated browser shell system information.\n', stderr: '', exitCode: 0 }
    }
    if (arg === '--version') {
      return { stdout: 'uname (dsh-browser emulated shell)\n', stderr: '', exitCode: 0 }
    }
    if (arg.startsWith('--')) {
      const mapped = LONG_FLAGS[arg]
      if (mapped === undefined) return { stdout: '', stderr: `uname: unrecognized option '${arg}'\n`, exitCode: 1 }
      if (mapped === 'a') { for (const f of ALL) selected.add(f) }
      else selected.add(mapped)
      continue
    }
    if (arg.startsWith('-') && arg.length > 1) {
      for (const ch of arg.slice(1)) {
        if (ch === 'a') { for (const f of ALL) selected.add(f) }
        else if (ch in FIELDS) selected.add(ch as Flag)
        else return { stdout: '', stderr: `uname: invalid option -- '${ch}'\n`, exitCode: 1 }
      }
      continue
    }
    return { stdout: '', stderr: `uname: extra operand '${arg}'\n`, exitCode: 1 }
  }
  if (selected.size === 0) selected.add('s')
  const out = ORDER.filter(f => selected.has(f)).map(f => FIELDS[f]).join(' ')
  return { stdout: `${out}\n`, stderr: '', exitCode: 0 }
})
