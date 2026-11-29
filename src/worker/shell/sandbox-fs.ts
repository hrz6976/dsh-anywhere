/**
 * The harness's `landlock-run` confinement as a just-bash `IFileSystem` wrapper.
 *
 * The sandbox plugins launch commands as `landlock-run --ro <dir>… --rw <dir>… -- <argv>`. Upstream's
 * Worker enforced that on its own text-only shell; this reproduces the same rules for just-bash:
 * reads are allowed under ro ∪ rw roots, writes only under rw roots, `/tmp` maps into the Worker's
 * temp directory, and `/dev/null` always exists. Denials use the same EACCES dialect, which the
 * sandbox plugin turns into its escalation hint.
 */
import type { CpOptions, FileContent, FsStat, IFileSystem, MkdirOptions, RmOptions } from 'just-bash/browser'
import { DSH_TMP } from '../../../../deepseek-harness/packages/experimental/webworker-runtime/src/storage/paths.ts'
import { normalize } from './vfs-fs.ts'

const NULL_PATH = '/dev/null'

export interface Grants {
  readonly readOnly: readonly string[]
  readonly readWrite: readonly string[]
}

/** Map a launcher path (absolute, or relative to `cwd`) into the Worker VFS. */
export function vfsPath(path: string, cwd: string): string {
  const absolute = normalize(path.startsWith('/') ? path : `${cwd}/${path}`)
  if (absolute === '/tmp') return DSH_TMP
  if (absolute.startsWith('/tmp/')) return `${DSH_TMP}${absolute.slice(4)}`
  return absolute
}

const contains = (root: string, path: string): boolean => root === '/' || path === root || path.startsWith(`${root}/`)

function denied(syscall: string, path: string): Error {
  return Object.assign(new Error(`EACCES: permission denied, ${syscall} '${path}'`), { code: 'EACCES', syscall, path })
}

export class SandboxFileSystem implements IFileSystem {
  private readonly readable: string[]
  private readonly writable: string[]

  constructor(private readonly base: IFileSystem, grants: Grants, cwd: string) {
    this.writable = grants.readWrite.map(p => vfsPath(p, cwd))
    this.readable = [...grants.readOnly.map(p => vfsPath(p, cwd)), ...this.writable]
  }

  private read(path: string, syscall: string): string {
    const target = vfsPath(path, '/')
    if (target !== NULL_PATH && !this.readable.some(root => contains(root, target))) throw denied(syscall, path)
    return target
  }

  private write(path: string, syscall: string): string {
    const target = vfsPath(path, '/')
    if (target !== NULL_PATH && !this.writable.some(root => contains(root, target))) throw denied(syscall, path)
    return target
  }

  async readFile(path: string, options?: Parameters<IFileSystem['readFile']>[1]): Promise<string> {
    const target = this.read(path, 'open')
    return target === NULL_PATH ? '' : await this.base.readFile(target, options)
  }
  async readFileBuffer(path: string): Promise<Uint8Array> {
    const target = this.read(path, 'open')
    return target === NULL_PATH ? new Uint8Array() : await this.base.readFileBuffer(target)
  }
  async writeFile(path: string, content: FileContent, options?: Parameters<IFileSystem['writeFile']>[2]): Promise<void> {
    const target = this.write(path, 'open')
    if (target !== NULL_PATH) await this.base.writeFile(target, content, options)
  }
  async appendFile(path: string, content: FileContent, options?: Parameters<IFileSystem['appendFile']>[2]): Promise<void> {
    const target = this.write(path, 'open')
    if (target !== NULL_PATH) await this.base.appendFile(target, content, options)
  }
  async exists(path: string): Promise<boolean> {
    const target = vfsPath(path, '/')
    if (target === NULL_PATH) return true
    return this.readable.some(root => contains(root, target)) && await this.base.exists(target)
  }
  async stat(path: string): Promise<FsStat> {
    const target = this.read(path, 'stat')
    if (target === NULL_PATH) return { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o666, size: 0, mtime: new Date(0) }
    return await this.base.stat(target)
  }
  async lstat(path: string): Promise<FsStat> { return await this.stat(path) }
  async mkdir(path: string, options?: MkdirOptions): Promise<void> { await this.base.mkdir(this.write(path, 'mkdir'), options) }
  async readdir(path: string): Promise<string[]> { return await this.base.readdir(this.read(path, 'scandir')) }
  async readdirWithFileTypes(path: string) {
    const target = this.read(path, 'scandir')
    return this.base.readdirWithFileTypes ? await this.base.readdirWithFileTypes(target) : []
  }
  async rm(path: string, options?: RmOptions): Promise<void> { await this.base.rm(this.write(path, 'rm'), options) }
  async cp(src: string, dest: string, options?: CpOptions): Promise<void> { await this.base.cp(this.read(src, 'copyfile'), this.write(dest, 'copyfile'), options) }
  async mv(src: string, dest: string): Promise<void> { await this.base.mv(this.write(src, 'rename'), this.write(dest, 'rename')) }
  resolvePath(base: string, path: string): string { return this.base.resolvePath(base, path) }
  getAllPaths(): string[] { return this.base.getAllPaths().filter(p => this.readable.some(root => contains(root, p))) }
  async chmod(path: string, mode: number): Promise<void> { await this.base.chmod(this.write(path, 'chmod'), mode) }
  async symlink(target: string, linkPath: string): Promise<void> { await this.base.symlink(target, this.write(linkPath, 'symlink')) }
  async link(existing: string, next: string): Promise<void> { await this.base.link(this.read(existing, 'link'), this.write(next, 'link')) }
  async readlink(path: string): Promise<string> { return await this.base.readlink(this.read(path, 'readlink')) }
  async realpath(path: string): Promise<string> { return await this.base.realpath(this.read(path, 'realpath')) }
  async utimes(path: string, atime: Date, mtime: Date): Promise<void> { await this.base.utimes(this.write(path, 'utime'), atime, mtime) }
}
