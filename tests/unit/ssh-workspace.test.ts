import { execFileSync, spawnSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { quote, sshScript } from '../../src/shared/ssh-workspace.ts'

const shells = [{ name: 'sh', args: [] as string[] }]
if (spawnSync('fish', ['--version']).status === 0) shells.push({ name: 'fish', args: ['--no-config'] })

it.each(shells)('runs POSIX directory commands through a $name login shell', ({ name, args }) => {
  const path = "O'Brien $HOME * \\\\ x\\'y"
  const script = sshScript(`for f in ${quote(path)}; do printf '%s\\0' "$f"; done`)
  expect(execFileSync(name, [...args, '-c', script], { encoding: 'utf8' })).toBe(path + '\0')
})
