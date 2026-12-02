import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { nodeFs } from 'unkernel/node'
import type { SharedFileIO } from '../../src/worker/vm/guest-paths.ts'

export async function shareVmWorkspace() {
  const base = await mkdtemp(join(tmpdir(), 'dsh-bridge-vm-'))
  const workspaces = join(base, 'workspaces')
  const home = join(base, 'root/.dsh')
  await mkdir(join(workspaces, 'default'), { recursive: true })
  await mkdir(join(home, 'attachments'), { recursive: true })
  const file = (path: string) => join(base, path)
  const fs: SharedFileIO = {
    readFile: (path, options) => readFile(file(path), options),
    stat: (path) => stat(file(path)),
    writeFile: (path, data, options) => writeFile(file(path), data, options),
    mkdir: (path, options) => mkdir(file(path), options as { recursive: true; mode?: number }),
    rename: (from, to) => rename(file(from), file(to)),
    rm: (path, options) => rm(file(path), options),
  }
  return {
    fs,
    mounts: { '/workspaces': nodeFs(workspaces), '/root/.dsh': nodeFs(home) },
    close: () => rm(base, { force: true, recursive: true }),
  }
}
