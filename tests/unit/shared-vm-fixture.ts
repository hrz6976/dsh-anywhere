import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { nodeFs } from 'unkernel/node'
import type { SharedFileIO } from '../../src/worker/vm/guest-paths.ts'

export async function shareVmWorkspace() {
  const base = await mkdtemp(join(tmpdir(), 'dsh-bridge-vm-'))
  const workspaces = join(base, 'workspaces')
  const userHome = join(base, 'root')
  const guestTmp = join(base, 'tmp')
  await mkdir(join(workspaces, 'default'), { recursive: true })
  await mkdir(join(userHome, '.dsh/attachments'), { recursive: true })
  await mkdir(guestTmp, { recursive: true })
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
    mounts: { '/workspaces': nodeFs(workspaces), '/root': nodeFs(userHome) },
    async mountTmp(kernel: { exec: (file: string, args: readonly string[], opts?: { user?: string }) => Promise<{ exitCode: number | null; stderr: string }>; mount: (path: string, fs: ReturnType<typeof nodeFs>) => Promise<unknown> }) {
      const umount = await kernel.exec('sh', ['-ec', '! mountpoint -q /tmp || umount -l /tmp'], { user: 'root' })
      if (umount.exitCode !== 0) throw new Error(`Failed to unmount /tmp: ${umount.stderr}`)
      await kernel.mount('/tmp', nodeFs(guestTmp))
    },
    close: () => rm(base, { force: true, recursive: true }),
  }
}
