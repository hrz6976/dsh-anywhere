/**
 * `git` as a just-bash custom command, on isomorphic-git.
 *
 * It operates through the shell's own filesystem (`ctx.fs`), so the harness sandbox applies to git
 * exactly as to `touch` or `mv`: in read-only mode `git commit` fails with EACCES. A practical subset
 * of porcelain is supported; anything else fails with a clear message.
 *
 * Network commands (clone/fetch/pull/push/ls-remote) go through a CORS proxy, because git hosts
 * send no CORS headers: `DSH_GIT_CORS_PROXY` (set by the app from its relay setting). Credentials
 * come from `GIT_TOKEN` / `GITHUB_TOKEN`, or `user:token@` in the remote URL.
 */
import git, { type PromiseFsClient } from 'isomorphic-git'
import http from 'isomorphic-git/http/web'
import { createTwoFilesPatch } from 'diff'
import { defineCommand, type IFileSystem } from 'just-bash/browser'

class UsageError extends Error {}

type IsoFs = PromiseFsClient

/** isomorphic-git's promise FsClient over a just-bash filesystem. */
function isoFs(shell: IFileSystem): IsoFs {
  const stat = async (path: string) => {
    const st = await shell.stat(path)
    const ms = st.mtime.getTime()
    return {
      isFile: () => st.isFile, isDirectory: () => st.isDirectory, isSymbolicLink: () => st.isSymbolicLink,
      mode: st.mode, size: st.size, mtimeMs: ms, ctimeMs: ms, mtime: st.mtime, ctime: st.mtime,
      ino: Number(st.ino ?? 0), dev: Number(st.dev ?? 0), uid: 1000, gid: 1000,
    }
  }
  return {
    promises: {
      readFile: async (path: string, options?: string | { encoding?: string }) => {
        const encoding = typeof options === 'string' ? options : options?.encoding
        return encoding ? await shell.readFile(path, encoding as 'utf8') : await shell.readFileBuffer(path)
      },
      writeFile: async (path: string, data: string | Uint8Array) => { await shell.writeFile(path, data) },
      unlink: async (path: string) => { await shell.rm(path) },
      readdir: async (path: string) => await shell.readdir(path),
      mkdir: async (path: string) => { await shell.mkdir(path) },
      rmdir: async (path: string) => { await shell.rm(path, { recursive: false }) },
      stat,
      lstat: stat,
      readlink: async (path: string) => await shell.readlink(path),
      symlink: async (target: string, path: string) => { await shell.symlink(target, path) },
      chmod: async (path: string, mode: number) => { await shell.chmod(path, mode) },
    } as unknown as PromiseFsClient['promises'],
  }
}

/** The `git` command for just-bash. */
export const gitCommand = defineCommand('git', async (args, ctx) => {
  const env = Object.fromEntries(ctx.env)
  let stdout = ''
  let stderr = ''
  const out = (text: string): void => { stdout += text }
  const err = (text: string): void => { stderr += text }
  try {
    const exitCode = await dispatch(isoFs(ctx.fs), args, ctx.cwd, env, out, err)
    return { stdout, stderr, exitCode }
  } catch (error) {
    if (error instanceof UsageError) return { stdout, stderr: `${stderr}${error.message}\n`, exitCode: 129 }
    const message = error instanceof Error ? error.message : String(error)
    return { stdout, stderr: `${stderr}fatal: ${message}\n`, exitCode: 128 }
  }
})

function resolvePath(cwd: string, path: string): string {
  const joined = path.startsWith('/') ? path : `${cwd.replace(/\/+$/, '')}/${path}`
  const parts: string[] = []
  for (const part of joined.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

/** Minimal getopt: `--flag`, `--key=value`, `-k value`, `-abc` (boolean cluster), positionals. */
function parse(args: readonly string[], valued: readonly string[] = []) {
  const flags = new Map<string, string | true>()
  const positional: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--') { positional.push(...args.slice(i + 1)); break }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      if (eq !== -1) flags.set(arg.slice(2, eq), arg.slice(eq + 1))
      else if (valued.includes(arg.slice(2)) && i + 1 < args.length) flags.set(arg.slice(2), args[++i]!)
      else flags.set(arg.slice(2), true)
    } else if (arg.startsWith('-') && arg.length > 1) {
      const name = arg.slice(1)
      if (valued.includes(name)) flags.set(name, args[++i] ?? '')
      else if (valued.includes(name[0]!) && name.length > 1) flags.set(name[0]!, name.slice(1))
      else for (const c of name) flags.set(c, true)
    } else positional.push(arg)
  }
  const str = (...names: string[]): string | undefined => {
    for (const name of names) { const v = flags.get(name); if (typeof v === 'string') return v }
    return undefined
  }
  const has = (...names: string[]): boolean => names.some(name => flags.has(name))
  return { positional, str, has }
}

async function findRepo(fs: IsoFs, cwd: string): Promise<string> {
  try {
    return await git.findRoot({ fs, filepath: cwd })
  } catch {
    throw new Error('not a git repository (or any of the parent directories): .git')
  }
}

async function author(fs: IsoFs, dir: string, env: Readonly<Record<string, string>>): Promise<{ name: string; email: string }> {
  const name = env.GIT_AUTHOR_NAME ?? await git.getConfig({ fs, dir, path: 'user.name' }) as string | undefined
  const email = env.GIT_AUTHOR_EMAIL ?? await git.getConfig({ fs, dir, path: 'user.email' }) as string | undefined
  return { name: name ?? 'DeepSeek Harness', email: email ?? 'dsh@browser.invalid' }
}

let defaultCorsProxy: string | undefined

/**
 * Live progress for interactive use. just-bash returns a command's output only when it finishes,
 * so a terminal installs a sink while a line runs and git reports transfer progress to it.
 */
let progressSink: ((line: string) => void) | undefined
export function setGitProgressSink(sink: ((line: string) => void) | undefined): void { progressSink = sink }

function onProgress(): ((event: { phase: string; loaded: number; total?: number }) => void) | undefined {
  const sink = progressSink
  if (sink === undefined) return undefined
  let last = 0
  return ({ phase, loaded, total }) => {
    const now = Date.now()
    if (now - last < 150 && (total === undefined || loaded < total)) return
    last = now
    const amount = total ? `${String(Math.floor(loaded / total * 100))}% (${String(loaded)}/${String(total)})` : String(loaded)
    sink(`${phase}: ${amount}`)
  }
}

/** The relay-derived CORS proxy used when a shell's environment sets no DSH_GIT_CORS_PROXY. */
export function setDefaultGitCorsProxy(url: string | null): void { defaultCorsProxy = url ?? undefined }

function network(env: Readonly<Record<string, string>>) {
  const corsProxy = env.DSH_GIT_CORS_PROXY || defaultCorsProxy
  const token = env.GIT_TOKEN ?? env.GITHUB_TOKEN ?? env.GH_TOKEN
  return {
    http,
    corsProxy,
    onProgress: onProgress(),
    onAuth: token === undefined ? undefined : () => ({ username: token, password: 'x-oauth-basic' }),
  }
}

const short = (oid: string): string => oid.slice(0, 7)

/** Status letters per isomorphic-git status matrix row [path, HEAD, WORKDIR, STAGE]. */
function describe(head: number, workdir: number, stage: number): { staged: string; unstaged: string } {
  const staged = head === 0 && stage !== 0 ? 'A' : head === 1 && stage === 0 ? 'D' : head === 1 && stage === 3 ? 'M' : head === 1 && stage === 2 && workdir === 2 ? 'M' : ' '
  let unstaged = ' '
  if (head === 0 && stage === 0 && workdir === 2) unstaged = '?'
  else if (workdir === 0 && stage !== 0) unstaged = 'D'
  else if (workdir === 2 && stage === 1) unstaged = 'M'
  else if (workdir === 2 && stage === 3) unstaged = 'M'
  return { staged: staged === ' ' && head === 1 && workdir === 2 && stage === 2 ? 'M' : staged, unstaged }
}

async function dispatch(fs: IsoFs, args: readonly string[], cwd: string, env: Readonly<Record<string, string>>, out: (t: string) => void, err: (t: string) => void): Promise<number> {
  // Global `-C <dir>`.
  let rest = [...args]
  while (rest[0] === '-C') { cwd = resolvePath(cwd, rest[1] ?? '.'); rest = rest.slice(2) }
  const [command, ...params] = rest
  switch (command) {
    case undefined: case 'help': case '--help':
      out('usage: git <command> [<args>]\n\nSupported in the browser: init clone status add rm commit log diff show branch checkout switch\n  restore reset remote fetch pull push config rev-parse ls-files ls-remote tag\n')
      return command === undefined ? 1 : 0
    case 'version': case '--version':
      out(`git version isomorphic-git ${git.version()}\n`)
      return 0

    case 'init': {
      const o = parse(params, ['b', 'initial-branch'])
      const dir = resolvePath(cwd, o.positional[0] ?? '.')
      await fs.promises.mkdir(dir).catch(() => undefined)
      await git.init({ fs, dir, defaultBranch: o.str('b', 'initial-branch') ?? 'main' })
      out(`Initialized empty Git repository in ${dir}/.git/\n`)
      return 0
    }

    case 'clone': {
      const o = parse(params, ['b', 'branch', 'depth'])
      const url = o.positional[0]
      if (url === undefined) throw new UsageError('usage: git clone <repo> [<dir>] [--depth N] [-b <branch>]')
      const name = url.replace(/\/+$/, '').split('/').at(-1)!.replace(/\.git$/, '')
      const dir = resolvePath(cwd, o.positional[1] ?? name)
      err(`Cloning into '${o.positional[1] ?? name}'...\n`)
      const depth = o.str('depth')
      await git.clone({
        fs, dir, url, ...network(env), ref: o.str('b', 'branch'), singleBranch: o.has('single-branch') || depth !== undefined,
        ...depth === undefined ? {} : { depth: Number(depth) },
      })
      return 0
    }

    case 'status': {
      const dir = await findRepo(fs, cwd)
      const o = parse(params)
      const branch = await git.currentBranch({ fs, dir, fullname: false })
      const rows = await git.statusMatrix({ fs, dir })
      const changes = rows.filter(([, h, w, s]) => !(h === 1 && w === 1 && s === 1))
      if (o.has('s', 'short', 'porcelain')) {
        if (o.has('b', 'branch')) out(`## ${branch ?? 'HEAD (no branch)'}\n`)
        for (const [path, h, w, s] of changes) {
          const d = describe(h, w, s)
          out(d.unstaged === '?' ? `?? ${path}\n` : `${d.staged}${d.unstaged} ${path}\n`)
        }
        return 0
      }
      out(branch === undefined ? 'HEAD detached\n' : `On branch ${branch}\n`)
      const staged: string[] = []
      const unstaged: string[] = []
      const untracked: string[] = []
      for (const [path, h, w, s] of changes) {
        const d = describe(h, w, s)
        if (d.unstaged === '?') { untracked.push(path); continue }
        const label = (c: string): string => c === 'A' ? 'new file:   ' : c === 'D' ? 'deleted:    ' : 'modified:   '
        if (d.staged !== ' ') staged.push(`\t${label(d.staged)}${path}`)
        if (d.unstaged !== ' ') unstaged.push(`\t${label(d.unstaged)}${path}`)
      }
      if (staged.length > 0) out(`\nChanges to be committed:\n${staged.join('\n')}\n`)
      if (unstaged.length > 0) out(`\nChanges not staged for commit:\n${unstaged.join('\n')}\n`)
      if (untracked.length > 0) out(`\nUntracked files:\n${untracked.map(p => `\t${p}`).join('\n')}\n`)
      if (changes.length === 0) out('nothing to commit, working tree clean\n')
      return 0
    }

    case 'add': {
      const dir = await findRepo(fs, cwd)
      const o = parse(params)
      const all = o.has('A', 'all') || o.positional.includes('.') && cwd === dir
      const rows = await git.statusMatrix({ fs, dir })
      const prefix = cwd === dir ? '' : `${cwd.slice(dir.length + 1)}/`
      const wanted = all ? [''] : o.positional.map(p => resolvePath(cwd, p).slice(dir.length + 1))
      if (wanted.length === 0) throw new UsageError('Nothing specified, nothing added.')
      const matches = (path: string): boolean => wanted.some(w => w === '' || path === w || path.startsWith(`${w}/`))
      let touched = 0
      for (const [path, h, w, s] of rows) {
        if (!matches(path) || (h === 1 && w === 1 && s === 1)) continue
        if (w === 0) await git.remove({ fs, dir, filepath: path })
        else await git.add({ fs, dir, filepath: path })
        touched += 1
      }
      if (touched === 0 && !all) {
        for (const w of wanted) {
          if (!rows.some(([path]) => path === w || path.startsWith(`${w}/`))) throw new Error(`pathspec '${w || prefix}' did not match any files`)
        }
      }
      return 0
    }

    case 'rm': {
      const dir = await findRepo(fs, cwd)
      const o = parse(params)
      for (const p of o.positional) {
        const abs = resolvePath(cwd, p)
        await git.remove({ fs, dir, filepath: abs.slice(dir.length + 1) })
        if (!o.has('cached')) await fs.promises.unlink(abs).catch(() => undefined)
        out(`rm '${abs.slice(dir.length + 1)}'\n`)
      }
      return 0
    }

    case 'commit': {
      const dir = await findRepo(fs, cwd)
      const o = parse(params, ['m', 'message'])
      const message = o.str('m', 'message')
      if (message === undefined) throw new UsageError('error: the browser git needs a message: git commit -m "<message>"')
      if (o.has('a', 'all')) {
        for (const [path, h, w, s] of await git.statusMatrix({ fs, dir })) {
          if (h === 1 && w === 0) await git.remove({ fs, dir, filepath: path })
          else if (h === 1 && w === 2 && s !== 2) await git.add({ fs, dir, filepath: path })
        }
      }
      const rows = await git.statusMatrix({ fs, dir })
      const staged = rows.filter(([, h, , s]) => (h === 0 && s !== 0) || (h === 1 && (s === 0 || s === 2 || s === 3)))
      if (staged.length === 0 && !o.has('allow-empty')) { out('nothing to commit, working tree clean\n'); return 1 }
      const oid = await git.commit({ fs, dir, message, author: await author(fs, dir, env) })
      const branch = await git.currentBranch({ fs, dir }) ?? 'HEAD'
      out(`[${branch} ${short(oid)}] ${message.split('\n')[0]}\n ${String(staged.length)} file${staged.length === 1 ? '' : 's'} changed\n`)
      return 0
    }

    case 'log': {
      const dir = await findRepo(fs, cwd)
      const o = parse(params, ['n', 'max-count'])
      const n = o.str('n', 'max-count') ?? o.positional.find(p => /^-\d+$/.test(p))?.slice(1)
      const ref = o.positional.find(p => !/^-\d+$/.test(p)) ?? 'HEAD'
      const commits = await git.log({ fs, dir, ref, ...n === undefined ? {} : { depth: Number(n) } })
      for (const { oid, commit } of commits) {
        if (o.has('oneline')) { out(`${short(oid)} ${commit.message.split('\n')[0]}\n`); continue }
        const date = new Date(commit.author.timestamp * 1000).toUTCString()
        out(`commit ${oid}\nAuthor: ${commit.author.name} <${commit.author.email}>\nDate:   ${date}\n\n${commit.message.replace(/\n$/, '').split('\n').map(l => `    ${l}`).join('\n')}\n\n`)
      }
      return 0
    }

    case 'diff': case 'show': {
      const dir = await findRepo(fs, cwd)
      const o = parse(params)
      if (command === 'show') {
        const ref = o.positional[0] ?? 'HEAD'
        const oid = await git.resolveRef({ fs, dir, ref }).catch(() => git.expandOid({ fs, dir, oid: ref }))
        const { commit } = await git.readCommit({ fs, dir, oid })
        out(`commit ${oid}\nAuthor: ${commit.author.name} <${commit.author.email}>\n\n${commit.message.split('\n').map(l => `    ${l}`).join('\n')}\n`)
        const parent = commit.parent[0]
        await diffTrees(fs, dir, parent, oid, o.has('stat', 'name-only'), out)
        return 0
      }
      await diffWorkdir(fs, dir, o.has('cached', 'staged'), o.has('stat', 'name-only'), out)
      return 0
    }

    case 'branch': {
      const dir = await findRepo(fs, cwd)
      const o = parse(params)
      if (o.has('d', 'D', 'delete')) {
        for (const ref of o.positional) { await git.deleteBranch({ fs, dir, ref }); out(`Deleted branch ${ref}.\n`) }
        return 0
      }
      if (o.has('m', 'move')) {
        const [from, to] = o.positional.length === 2 ? o.positional : [await git.currentBranch({ fs, dir }), o.positional[0]]
        await git.renameBranch({ fs, dir, oldref: from!, ref: to!, checkout: from === await git.currentBranch({ fs, dir }) })
        return 0
      }
      if (o.positional.length > 0) { await git.branch({ fs, dir, ref: o.positional[0]!, object: o.positional[1] }); return 0 }
      const current = await git.currentBranch({ fs, dir })
      const remote = o.has('a', 'r', 'remotes')
      for (const b of await git.listBranches({ fs, dir })) if (!o.has('r', 'remotes')) out(`${b === current ? '* ' : '  '}${b}\n`)
      if (remote) {
        for (const { remote: name } of await git.listRemotes({ fs, dir })) {
          for (const b of await git.listBranches({ fs, dir, remote: name })) out(`  remotes/${name}/${b}\n`)
        }
      }
      return 0
    }

    case 'checkout': case 'switch': case 'restore': {
      const dir = await findRepo(fs, cwd)
      const o = parse(params, ['b', 'c', 'B', 'source', 's'])
      const create = o.str('b', 'c', 'B')
      if (create !== undefined) {
        await git.branch({ fs, dir, ref: create, object: o.positional[0], checkout: true })
        err(`Switched to a new branch '${create}'\n`)
        return 0
      }
      const dashdash = params.indexOf('--')
      const paths = command === 'restore' ? o.positional : dashdash === -1 ? [] : params.slice(dashdash + 1)
      if (paths.length > 0) {
        if (o.has('staged') && command === 'restore') {
          for (const p of paths) await git.resetIndex({ fs, dir, filepath: resolvePath(cwd, p).slice(dir.length + 1) })
          return 0
        }
        await git.checkout({ fs, dir, ref: o.str('source', 's') ?? (dashdash > 0 ? params[0] : undefined), force: true, filepaths: paths.map(p => resolvePath(cwd, p).slice(dir.length + 1)) })
        return 0
      }
      const ref = o.positional[0]
      if (ref === undefined) throw new UsageError(`usage: git ${command} <branch>`)
      await git.checkout({ fs, dir, ref, force: o.has('f', 'force') })
      err(`Switched to branch '${ref}'\n`)
      return 0
    }

    case 'reset': {
      const dir = await findRepo(fs, cwd)
      const o = parse(params)
      const target = o.positional.find(p => !p.startsWith('-'))
      if (o.has('hard')) {
        const ref = target ?? 'HEAD'
        const oid = await git.resolveRef({ fs, dir, ref }).catch(() => git.expandOid({ fs, dir, oid: ref }))
        const branch = await git.currentBranch({ fs, dir, fullname: true })
        if (branch !== undefined) await git.writeRef({ fs, dir, ref: branch, value: oid, force: true })
        await git.checkout({ fs, dir, ref: branch ?? oid, force: true })
        out(`HEAD is now at ${short(oid)}\n`)
        return 0
      }
      const rows = await git.statusMatrix({ fs, dir })
      const paths = o.positional.length === 0 ? rows.map(([p]) => p) : o.positional.map(p => resolvePath(cwd, p).slice(dir.length + 1))
      for (const filepath of paths) await git.resetIndex({ fs, dir, filepath })
      return 0
    }

    case 'remote': {
      const dir = await findRepo(fs, cwd)
      const [sub, ...more] = params
      if (sub === 'add') { await git.addRemote({ fs, dir, remote: more[0]!, url: more[1]! }); return 0 }
      if (sub === 'remove' || sub === 'rm') { await git.deleteRemote({ fs, dir, remote: more[0]! }); return 0 }
      if (sub === 'set-url') { await git.addRemote({ fs, dir, remote: more[0]!, url: more[1]!, force: true }); return 0 }
      for (const { remote, url } of await git.listRemotes({ fs, dir })) {
        out(sub === '-v' ? `${remote}\t${url} (fetch)\n${remote}\t${url} (push)\n` : `${remote}\n`)
      }
      return 0
    }

    case 'fetch': case 'pull': case 'push': {
      const dir = await findRepo(fs, cwd)
      const o = parse(params)
      const remote = o.positional[0] ?? 'origin'
      const ref = o.positional[1]
      if (command === 'fetch') {
        const r = await git.fetch({ fs, dir, remote, ref, ...network(env) })
        if (r.fetchHead !== null) err(`From ${remote}\n * ${r.fetchHeadDescription ?? ''} -> FETCH_HEAD\n`)
        return 0
      }
      if (command === 'pull') {
        await git.pull({ fs, dir, remote, ref, author: await author(fs, dir, env), fastForwardOnly: o.has('ff-only'), ...network(env) })
        out('Already up to date or fast-forwarded.\n')
        return 0
      }
      const result = await git.push({ fs, dir, remote, ref, force: o.has('f', 'force'), ...network(env) })
      if (!result.ok) throw new Error(`push rejected: ${JSON.stringify(result.refs)}`)
      err(`To ${remote}\n${Object.entries(result.refs).map(([name, r]) => `   ${r.ok ? '' : '! [rejected] '}${name}`).join('\n')}\n`)
      return 0
    }

    case 'ls-remote': {
      const url = params.find(p => !p.startsWith('-'))
      if (url === undefined) throw new UsageError('usage: git ls-remote <url>')
      for (const r of await git.listServerRefs({ ...network(env), url })) out(`${r.oid}\t${r.ref}\n`)
      return 0
    }

    case 'config': {
      const o = parse(params)
      const dir = await findRepo(fs, cwd)
      const [path, value] = o.positional
      if (path === undefined) throw new UsageError('usage: git config <name> [<value>]')
      if (value === undefined) {
        const current = await git.getConfig({ fs, dir, path })
        if (current === undefined) return 1
        out(`${String(current)}\n`)
        return 0
      }
      await git.setConfig({ fs, dir, path, value })
      return 0
    }

    case 'rev-parse': {
      const o = parse(params)
      if (o.has('show-toplevel')) { out(`${await findRepo(fs, cwd)}\n`); return 0 }
      if (o.has('is-inside-work-tree')) { await findRepo(fs, cwd); out('true\n'); return 0 }
      const dir = await findRepo(fs, cwd)
      if (o.has('abbrev-ref')) { out(`${await git.currentBranch({ fs, dir }) ?? 'HEAD'}\n`); return 0 }
      for (const ref of o.positional.length === 0 ? ['HEAD'] : o.positional) {
        const oid = await git.resolveRef({ fs, dir, ref })
        out(`${o.has('short') ? short(oid) : oid}\n`)
      }
      return 0
    }

    case 'ls-files': {
      const dir = await findRepo(fs, cwd)
      for (const f of await git.listFiles({ fs, dir })) out(`${f}\n`)
      return 0
    }

    case 'tag': {
      const dir = await findRepo(fs, cwd)
      const o = parse(params, ['m'])
      if (o.positional.length === 0) { for (const t of await git.listTags({ fs, dir })) out(`${t}\n`); return 0 }
      const message = o.str('m')
      if (message === undefined) await git.tag({ fs, dir, ref: o.positional[0]!, object: o.positional[1] })
      else await git.annotatedTag({ fs, dir, ref: o.positional[0]!, message, object: o.positional[1], tagger: await author(fs, dir, env) })
      return 0
    }

    default:
      throw new UsageError(`git: '${command}' is not supported by the browser git (isomorphic-git). See 'git help'.`)
  }
}

const decoder = new TextDecoder()
const isBinary = (bytes: Uint8Array): boolean => bytes.subarray(0, 8000).includes(0)

function patch(path: string, before: Uint8Array | undefined, after: Uint8Array | undefined, summary: boolean, out: (t: string) => void): void {
  if (summary) { out(`${path}\n`); return }
  if ((before && isBinary(before)) || (after && isBinary(after))) { out(`diff --git a/${path} b/${path}\nBinary files differ\n`); return }
  const text = createTwoFilesPatch(before ? `a/${path}` : '/dev/null', after ? `b/${path}` : '/dev/null',
    before ? decoder.decode(before) : '', after ? decoder.decode(after) : '', undefined, undefined, { context: 3 })
  out(`diff --git a/${path} b/${path}\n${text.split('\n').slice(1).join('\n')}`)
}

/** Workdir vs index (default) or index vs HEAD (`--cached`). */
async function diffWorkdir(fs: IsoFs, dir: string, cached: boolean, summary: boolean, out: (t: string) => void): Promise<void> {
  const trees = cached ? [git.TREE({ ref: 'HEAD' }), git.STAGE()] : [git.STAGE(), git.WORKDIR()]
  const changes = await git.walk({
    fs, dir, trees,
    map: async (filepath, entries) => {
      if (filepath === '.') return undefined
      const [a, b] = entries
      if ((await a?.type()) === 'tree' || (await b?.type()) === 'tree') return undefined
      const [oa, ob] = await Promise.all([a?.oid(), b?.oid()])
      if (oa === ob) return undefined
      if (!cached && a === null) return undefined // untracked files are not part of `git diff`
      const [ca, cb] = await Promise.all([a?.content(), b?.content()])
      return { filepath, before: ca ?? undefined, after: cb ?? undefined }
    },
  }) as { filepath: string; before?: Uint8Array; after?: Uint8Array }[]
  for (const c of changes) patch(c.filepath, c.before, c.after, summary, out)
}

async function diffTrees(fs: IsoFs, dir: string, from: string | undefined, to: string, summary: boolean, out: (t: string) => void): Promise<void> {
  const trees = [from === undefined ? git.TREE({ ref: to }) : git.TREE({ ref: from }), git.TREE({ ref: to })]
  const changes = await git.walk({
    fs, dir, trees,
    map: async (filepath, [a, b]) => {
      if (filepath === '.') return undefined
      if ((await a?.type()) === 'tree' || (await b?.type()) === 'tree') return undefined
      const [oa, ob] = await Promise.all([a?.oid(), b?.oid()])
      if (from !== undefined && oa === ob) return undefined
      return { filepath, before: from === undefined ? undefined : await a?.content() ?? undefined, after: await b?.content() ?? undefined }
    },
  }) as { filepath: string; before?: Uint8Array; after?: Uint8Array }[]
  for (const c of changes) patch(c.filepath, c.before, c.after, summary, out)
}
