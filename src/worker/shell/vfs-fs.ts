/**
 * just-bash `IFileSystem` over the Worker's MemoryVfs: the same binary filesystem the harness,
 * its file tools and the OPFS mirror use, so shell writes persist like any other write.
 *
 * The VFS is symlink-free; link operations report ENOTSUP/EINVAL like a filesystem without them.
 */
import type { CpOptions, FileContent, FsStat, IFileSystem, MkdirOptions, RmOptions } from 'just-bash/browser'
import { requireActiveVfs } from '#dsh-runtime/storage/active.ts'
import { DSH_TMP } from '#dsh-runtime/storage/paths.ts'
import type { MemoryVfs } from '#dsh-runtime/index.ts'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const NULL_PATH = '/dev/null'
const NULL_STAT: FsStat = { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o666, size: 0, mtime: new Date(0) }

type Encoding = string | { encoding?: string | null } | undefined

function encodingOf(options: Encoding): string {
  const value = typeof options === 'string' ? options : options?.encoding ?? 'utf8'
  return value ?? 'utf8'
}

/** Decode bytes the way Node's Buffer#toString does for the encodings just-bash asks for. */
export function decode(bytes: Uint8Array, encoding: string): string {
  switch (encoding) {
    case 'binary': case 'latin1': { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return s }
    case 'base64': { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s) }
    case 'hex': return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
    default: return decoder.decode(bytes)
  }
}

export function encode(content: FileContent, encoding: string): Uint8Array {
  if (typeof content !== 'string') return content
  switch (encoding) {
    case 'binary': case 'latin1': return Uint8Array.from(content, c => c.charCodeAt(0) & 0xff)
    case 'base64': return Uint8Array.from(atob(content), c => c.charCodeAt(0))
    case 'hex': return Uint8Array.from(content.match(/../g) ?? [], h => Number.parseInt(h, 16))
    default: return encoder.encode(content)
  }
}

function fsError(code: string, syscall: string, path: string): Error {
  return Object.assign(new Error(`${code}: ${syscall} '${path}'`), { code, syscall, path })
}

export function normalize(path: string): string {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

/** Map a POSIX path (absolute, or relative to `cwd`) into the Worker VFS, redirecting `/tmp` to `DSH_TMP`. */
export function vfsPath(path: string, cwd = '/'): string {
  const absolute = normalize(path.startsWith('/') ? path : `${cwd}/${path}`)
  if (absolute === '/tmp') return DSH_TMP
  if (absolute.startsWith('/tmp/')) return `${DSH_TMP}${absolute.slice(4)}`
  return absolute
}

export class VfsFileSystem implements IFileSystem {
  constructor(private readonly vfsOf: () => MemoryVfs = () => requireActiveVfs() as MemoryVfs) {}

  private get vfs(): MemoryVfs { return this.vfsOf() }

  private async ready(path: string): Promise<void> { await this.vfs.whenReadable(path) }

  async readFile(path: string, options?: Encoding): Promise<string> {
    return decode(await this.readFileBuffer(path), encodingOf(options))
  }

  async readFileBuffer(path: string): Promise<Uint8Array> {
    const target = vfsPath(path)
    if (target === NULL_PATH) return new Uint8Array()
    await this.ready(target)
    return this.vfs.readFileSync(target) as Uint8Array
  }

  async writeFile(path: string, content: FileContent, options?: Encoding): Promise<void> {
    const target = vfsPath(path)
    if (target === NULL_PATH) return
    this.vfs.writeFileSync(target, encode(content, encodingOf(options)))
  }

  async appendFile(path: string, content: FileContent, options?: Encoding): Promise<void> {
    const target = vfsPath(path)
    if (target === NULL_PATH) return
    await this.ready(target)
    this.vfs.appendFileSync(target, encode(content, encodingOf(options)))
  }

  async exists(path: string): Promise<boolean> {
    const target = vfsPath(path)
    return target === NULL_PATH || this.vfs.existsSync(target)
  }

  async stat(path: string): Promise<FsStat> {
    const target = vfsPath(path)
    if (target === NULL_PATH) return NULL_STAT
    await this.ready(target)
    const st = this.vfs.statSync(target) as { isFile(): boolean; isDirectory(): boolean; mode: number; size: number; mtime: Date; ino?: number; dev?: number }
    return { isFile: st.isFile(), isDirectory: st.isDirectory(), isSymbolicLink: false, mode: Number(st.mode), size: Number(st.size), mtime: st.mtime, ino: st.ino, dev: st.dev }
  }

  async lstat(path: string): Promise<FsStat> { return await this.stat(path) }

  async mkdir(path: string, options?: MkdirOptions): Promise<void> {
    this.vfs.mkdirSync(vfsPath(path), { recursive: options?.recursive === true })
  }

  async readdir(path: string): Promise<string[]> { return this.vfs.readdirSync(vfsPath(path)) as string[] }

  async readdirWithFileTypes(path: string) {
    return (this.vfs.readdirSync(vfsPath(path), { withFileTypes: true }) as unknown as { name: string; isFile(): boolean; isDirectory(): boolean }[])
      .map(d => ({ name: d.name, isFile: d.isFile(), isDirectory: d.isDirectory(), isSymbolicLink: false }))
  }

  async rm(path: string, options?: RmOptions): Promise<void> {
    this.vfs.rmSync(vfsPath(path), { recursive: options?.recursive === true, force: options?.force === true })
  }

  async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    const from = vfsPath(src)
    const to = vfsPath(dest)
    const st = await this.stat(from)
    if (st.isDirectory) {
      if (options?.recursive !== true) throw fsError('EISDIR', 'cp', src)
      this.vfs.mkdirSync(to, { recursive: true })
      for (const name of await this.readdir(from)) await this.cp(`${from}/${name}`, `${to}/${name}`, options)
      return
    }
    this.vfs.writeFileSync(to, await this.readFileBuffer(from), { mode: st.mode & 0o7777 })
  }

  async mv(src: string, dest: string): Promise<void> {
    const from = vfsPath(src)
    await this.ready(from)
    this.vfs.renameSync(from, vfsPath(dest))
  }

  resolvePath(base: string, path: string): string {
    return normalize(path.startsWith('/') ? path : `${base}/${path}`)
  }

  getAllPaths(): string[] {
    const out: string[] = []
    const walk = (dir: string): void => {
      for (const name of this.vfs.readdirSync(dir) as string[]) {
        const path = dir === '/' ? `/${name}` : `${dir}/${name}`
        out.push(path)
        if (this.vfs.statSync(path).isDirectory()) walk(path)
      }
    }
    walk('/')
    return out
  }

  async chmod(path: string, mode: number): Promise<void> {
    const target = vfsPath(path)
    if (target !== NULL_PATH) this.vfs.chmodSync(target, mode)
  }
  async symlink(_target: string, linkPath: string): Promise<void> { throw fsError('ENOTSUP', 'symlink', linkPath) }
  async link(existing: string, next: string): Promise<void> { this.vfs.linkSync(vfsPath(existing), vfsPath(next)) }
  async readlink(path: string): Promise<string> { throw fsError('EINVAL', 'readlink', path) }
  async realpath(path: string): Promise<string> {
    const target = vfsPath(path)
    return target === NULL_PATH ? NULL_PATH : this.vfs.realpathSync(target)
  }
  async utimes(): Promise<void> {}
}
