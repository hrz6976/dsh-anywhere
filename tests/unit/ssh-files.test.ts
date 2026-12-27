import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { sshFiles } from '../../plugins/browser-workspace/src/ssh-files.ts'
import { sshScript } from '../../src/shared/ssh-workspace.ts'

const root = '/root/.dsh/ssh-workspaces/key/demo project'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-files-'))
  const cwd = join(dir, 'demo project')
  mkdirSync(cwd)
  const access = sshFiles(root, async (workspace, command, signal) => {
    expect(workspace).toBe(root)
    signal.throwIfAborted()
    const { stdout, stderr, status } = spawnSync('/bin/sh', ['-c', sshScript(command)], { cwd, encoding: 'utf8' })
    return { stdout, stderr, exitCode: status ?? 1 }
  })
  return { ...access, cwd, close: () => rmSync(dir, { recursive: true }) }
}

it('reads real shell listings, byte ranges and UTF-8 pages in the verified directory', async ({ onTestFinished }) => {
  const { cwd, fs, close } = fixture()
  onTestFinished(close)
  const name = "a'b $(touch injected)\n.txt"
  mkdirSync(join(cwd, 'src'))
  const text = 'a'.repeat(512 * 1024 - 1) + '中文'
  writeFileSync(join(cwd, 'src', name), text)
  writeFileSync(join(cwd, '.hidden'), Buffer.from([0, 255, 13, 10]))
  const top = await fs.resolve(root)
  const entries = await fs.listDir(top)
  expect(entries.map(e => e.name).sort()).toEqual(['.hidden', 'src'])
  const folder = await fs.resolve(root + '/src')
  const [file] = await fs.listDir(folder)
  expect(file.name).toBe(name)
  expect((await fs.stat(file.target))?.size).toBe(Buffer.byteLength(text))
  let content = ''
  for await (const chunk of await fs.streamText(file.target)) content += chunk
  expect(content).toBe(text)
  expect(await fs.listDir(folder)).toHaveLength(1)
  const binary = await fs.resolve(root + '/.hidden')
  await expect(fs.readBytes(binary, undefined, 3)).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
  expect(await fs.readBytes(binary, undefined, 4)).toEqual(Buffer.from([0, 255, 13, 10]))
  expect(await fs.readByteRange(binary, { offset: 1, length: 2 })).toEqual(Buffer.from([255, 13]))
})

it('rejects other workspace paths, traversal and symbolic links for file and directory access', async ({ onTestFinished }) => {
  const { cwd, fs, close } = fixture()
  onTestFinished(close)
  writeFileSync(join(cwd, '../other'), 'outside')
  symlinkSync('../other', join(cwd, 'link'))
  symlinkSync('..', join(cwd, 'parent'))
  expect(await fs.listDir(await fs.resolve(root))).toEqual([])
  for (const path of ['/workspaces/default', root + '2', root + '/../other', root + '/./file', root + '/x\0']) {
    await expect(fs.resolve(path)).rejects.toThrow('Outside')
  }
  for (const path of ['/link', '/parent/other']) {
    await expect(fs.readBytes(await fs.resolve(root + path), undefined, 20)).rejects.toThrow()
  }
  await expect(fs.listDir(await fs.resolve(root + '/parent'))).rejects.toThrow()
})

it.skipIf(spawnSync('rg', ['--version']).status !== 0)('runs upstream file search arguments in the requested SSH subdirectory', async ({ onTestFinished }) => {
  const { cwd, remote, close } = fixture()
  onTestFinished(close)
  const folder = "user's work"
  mkdirSync(join(cwd, folder))
  writeFileSync(join(cwd, 'another.txt'), '')
  writeFileSync(join(cwd, folder, 'visible.txt'), '')
  writeFileSync(join(cwd, folder, "skip'me.txt"), '')
  const result = await remote.search({
    argv: ['--files', '--null', '--path-separator=/', "--glob=!skip'me.txt"], cwd: root + '/' + folder,
  }, new AbortController().signal)
  expect(result.exitCode).toBe(0)
  expect(result.stdout).toBe('visible.txt\0')
})
