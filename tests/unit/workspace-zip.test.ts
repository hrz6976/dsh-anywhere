import { unzipSync, zipSync } from 'fflate'
import { expect, it } from 'vitest'
import { buildWorkspaceArchive, buildWorkspaceZip, readWorkspaceArchive } from '../../src/page/workspace-zip.ts'

async function readFolder(dir: string) {
  return { files: dir === '/empty' ? [] : [{ path: 'src/file.txt', bytes: new TextEncoder().encode(dir) }] }
}

it('keeps a single folder flat for Files downloads and ZIP re-import', async () => {
  const { blob, files } = await buildWorkspaceZip(['/workspaces/project'], readFolder)
  expect(files).toBe(1)
  expect(Object.keys(unzipSync(new Uint8Array(await blob.arrayBuffer())))).toEqual(['src/file.txt'])
})

it('preserves empty roots and disambiguates names on case-insensitive filesystems', async () => {
  const dirs = ['/one/Notes', '/two/notes-2', '/three/notes', '/workspaces/文档', '/empty']
  const { blob, files } = await buildWorkspaceZip(dirs, readFolder)
  expect(files).toBe(4)
  const entries = unzipSync(new Uint8Array(await blob.arrayBuffer()))
  expect(Object.keys(entries)).toEqual([
    'Notes/src/file.txt', 'notes-2/src/file.txt', 'notes-3/src/file.txt', '文档/src/file.txt', 'empty/',
  ])
  expect(new TextDecoder().decode(entries['notes-3/src/file.txt'])).toBe('/three/notes')
})

it('rejects incomplete exports if any folder cannot be read', async () => {
  await expect(buildWorkspaceZip(['/one', '/missing'], async dir => {
    if (dir === '/missing') throw new Error('missing folder')
    return readFolder(dir)
  })).rejects.toThrow('missing folder')
})

it('round-trips ordered workspace folders, shared roots, duplicate names and empty roots', async () => {
  const { blob } = await buildWorkspaceArchive([
    { title: 'Design', folders: ['/one/Docs', '/empty', '/two/docs'] },
    { title: '计划', folders: ['/two/docs'] },
  ], readFolder)
  const result = await readWorkspaceArchive(new File([blob], 'workspaces.zip'))
  expect(result.groups).toEqual([
    { title: 'Design', folders: ['Docs', 'empty', 'docs-2'] },
    { title: '计划', folders: ['docs-2'] },
  ])
  expect(result.files.map(file => file.path)).toEqual(['Docs/src/file.txt', 'empty/', 'docs-2/src/file.txt'])
})

it('offers grouping for folder-only ZIPs and leaves ordinary projects intact', async () => {
  const archive = async (...paths: string[]) => readWorkspaceArchive(new File([
    zipSync(Object.fromEntries(paths.map(path => [path, new Uint8Array()]))) as Uint8Array<ArrayBuffer>,
  ], 'repo.zip'))
  expect((await archive('a/1', 'b/', '__MACOSX/a')).roots).toEqual(['a', 'b'])
  expect((await archive('a/1', 'b/2', 'README.md')).roots).toEqual([])
  await expect(archive('../outside.txt')).rejects.toThrow()
  await expect(archive('/root/.dsh/file')).rejects.toThrow()
  await expect(archive('a/1', '.dsh-workspaces.json')).rejects.toThrow()
})
