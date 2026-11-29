// `rg` custom command over just-bash's `IFileSystem`.
//
// `just-bash`'s built-in `rg` has three gaps that break the harness's `glob` (and sometimes `grep`)
// tools:
// - `**/` does not match zero directories (so `**/*.md` misses root files and `!**/.git/**` leaks
//   `.git/HEAD`).
// - `--glob=!**` + `--glob={dir}/` directory-pruning rules (emitted by `glob` for any path-prefixed
//   pattern such as `docs/*.md`) do not follow ripgrep's last-match-wins override semantics and
//   return zero matches.
// - `--sort=modified` is unsupported.
//
// Here, `--files` runs a small ripgrep-compatible walker directly on `ctx.fs` (preserving sandbox
// confinement for free), and content search delegates to `just-bash`'s built-in `rg` with `--no-config`
// stripped and `**/` globs expanded for depth-0 matches.
import { Bash, defineCommand, type IFileSystem } from 'just-bash/browser'

interface GlobRule {
  readonly negated: boolean
  readonly onlyDir: boolean
  readonly hasSlash: boolean
  readonly regex: RegExp
}

const REGEX_META = /[.+^$()|\\]/

/** Convert a ripgrep glob pattern (without leading `!`, leading `/`, or trailing `/`) to regex source. */
function globToRegexSource(pattern: string): string {
  let out = ''
  let i = 0
  let braceDepth = 0
  while (i < pattern.length) {
    const ch = pattern[i]!
    if (ch === '\\') {
      if (i + 1 >= pattern.length) throw new Error(`error parsing glob '${pattern}': trailing backslash`)
      const next = pattern[i + 1]!
      out += REGEX_META.test(next) || next === '[' || next === ']' || next === '{' || next === '}' || next === '*' || next === '?' ? `\\${next}` : next
      i += 2
      continue
    }
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // `**/` matches zero or more directory segments.
        if (pattern[i + 2] === '/') {
          out += '(?:.+/)?'
          i += 3
          continue
        }
        out += '.*'
        i += 2
        continue
      }
      out += '[^/]*'
      i += 1
      continue
    }
    if (ch === '/' && pattern[i + 1] === '*' && pattern[i + 2] === '*' && (i + 3 === pattern.length || pattern[i + 3] === '/')) {
      // `/**` at end (or `/**/` mid-pattern) matches zero or more nested segments.
      if (i + 3 === pattern.length) {
        out += '(?:/.*)?'
        i += 3
      } else {
        out += '(?:/.*)?/'
        i += 4
      }
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      i += 1
      continue
    }
    if (ch === '[') {
      let j = i + 1
      let cls = '['
      if (j < pattern.length && (pattern[j] === '!' || pattern[j] === '^')) {
        cls += '^'
        j += 1
      }
      if (j < pattern.length && pattern[j] === ']') {
        cls += '\\]'
        j += 1
      }
      let closed = false
      while (j < pattern.length) {
        const c = pattern[j]!
        if (c === ']') { closed = true; j += 1; break }
        if (c === '\\' && j + 1 < pattern.length) { cls += `\\${pattern[j + 1]!}`; j += 2; continue }
        cls += c
        j += 1
      }
      if (!closed) throw new Error(`error parsing glob '${pattern}': unclosed character class`)
      out += `${cls}]`
      i = j
      continue
    }
    if (ch === '{') {
      braceDepth += 1
      out += '(?:'
      i += 1
      continue
    }
    if (ch === ',' && braceDepth > 0) {
      out += '|'
      i += 1
      continue
    }
    if (ch === '}') {
      if (braceDepth === 0) throw new Error(`error parsing glob '${pattern}': unmatched '}'`)
      braceDepth -= 1
      out += ')'
      i += 1
      continue
    }
    out += REGEX_META.test(ch) ? `\\${ch}` : ch
    i += 1
  }
  if (braceDepth !== 0) throw new Error(`error parsing glob '${pattern}': unclosed '{'`)
  return out
}

function compileGlob(raw: string, caseInsensitive: boolean): GlobRule {
  let negated = false
  let pat = raw
  if (pat.startsWith('!')) { negated = true; pat = pat.slice(1) }
  else if (pat.startsWith('\\!')) { pat = pat.slice(1) }

  let onlyDir = false
  if (pat.length > 1 && pat.endsWith('/')) { onlyDir = true; pat = pat.slice(0, -1) }

  let anchored = false
  if (pat.startsWith('/')) { anchored = true; pat = pat.slice(1) }

  const hasSlash = anchored || pat.includes('/')
  const regex = new RegExp(`^${globToRegexSource(pat)}$`, caseInsensitive ? 'i' : '')
  return { negated, onlyDir, hasSlash, regex }
}

/** Ripgrep override-glob evaluation: last matching rule wins; files require a positive match when any positive file rule exists. */
function matchesRules(rules: readonly GlobRule[], candidate: string, isDir: boolean, hasPositiveFileRule: boolean): boolean {
  const slash = candidate.lastIndexOf('/')
  const base = slash === -1 ? candidate : candidate.slice(slash + 1)
  let verdict: 'include' | 'exclude' | null = null
  for (const rule of rules) {
    if (rule.onlyDir && !isDir) continue
    if (rule.regex.test(rule.hasSlash ? candidate : base)) {
      verdict = rule.negated ? 'exclude' : 'include'
    }
  }
  if (isDir) return verdict !== 'exclude'
  if (verdict === 'exclude') return false
  if (verdict === 'include') return true
  return !hasPositiveFileRule
}

type SortKey = 'none' | 'path' | 'modified'

interface FilesOptions {
  hidden: boolean
  globs: Array<{ pattern: string; caseInsensitive: boolean }>
  sort: SortKey
  sortReverse: boolean
  paths: string[]
}

function parseFilesArgs(args: readonly string[]): FilesOptions {
  const opts: FilesOptions = { hidden: false, globs: [], sort: 'none', sortReverse: false, paths: [] }
  let afterDash = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (afterDash) { opts.paths.push(arg); continue }
    if (arg === '--') { afterDash = true; continue }
    if (arg === '--files' || arg === '--no-config' || arg === '--no-ignore' || arg === '--no-ignore-vcs' || arg === '--no-ignore-dot') continue
    if (arg === '--hidden' || arg === '-.') { opts.hidden = true; continue }
    if (arg === '-g' || arg === '--glob') {
      const value = args[++i]
      if (value !== undefined) opts.globs.push({ pattern: value, caseInsensitive: false })
      continue
    }
    if (arg.startsWith('--glob=')) { opts.globs.push({ pattern: arg.slice(7), caseInsensitive: false }); continue }
    if (arg.startsWith('-g') && arg.length > 2) { opts.globs.push({ pattern: arg.slice(2), caseInsensitive: false }); continue }
    if (arg === '--iglob') {
      const value = args[++i]
      if (value !== undefined) opts.globs.push({ pattern: value, caseInsensitive: true })
      continue
    }
    if (arg.startsWith('--iglob=')) { opts.globs.push({ pattern: arg.slice(8), caseInsensitive: true }); continue }
    if (arg === '--sort' || arg === '--sortr') {
      const value = args[++i]
      opts.sortReverse = arg === '--sortr'
      opts.sort = value === 'modified' || value === 'path' ? value : 'none'
      continue
    }
    if (arg.startsWith('--sort=')) {
      const value = arg.slice(7)
      opts.sortReverse = false
      opts.sort = value === 'modified' || value === 'path' ? value : 'none'
      continue
    }
    if (arg.startsWith('--sortr=')) {
      const value = arg.slice(8)
      opts.sortReverse = true
      opts.sort = value === 'modified' || value === 'path' ? value : 'none'
      continue
    }
    if (!arg.startsWith('-')) opts.paths.push(arg)
  }
  if (opts.paths.length === 0) opts.paths.push('.')
  return opts
}

async function runRgFiles(args: readonly string[], fs: IFileSystem, cwd: string) {
  const opts = parseFilesArgs(args)
  let rules: GlobRule[]
  try {
    rules = opts.globs.map(g => compileGlob(g.pattern, g.caseInsensitive))
  } catch (error) {
    return { stdout: '', stderr: `${error instanceof Error ? error.message : String(error)}\n`, exitCode: 2 }
  }
  const hasPositiveFileRule = rules.some(r => !r.negated && !r.onlyDir)

  const matches: Array<{ path: string; abs: string }> = []
  let stderr = ''
  let hadError = false

  const walk = async (dirAbs: string, dirDisplay: string): Promise<void> => {
    let entries: Array<{ name: string; isFile: boolean; isDirectory: boolean }>
    try {
      if (fs.readdirWithFileTypes) {
        entries = await fs.readdirWithFileTypes(dirAbs)
      } else {
        const names = await fs.readdir(dirAbs)
        entries = await Promise.all(names.map(async (name) => {
          const st = await fs.stat(dirAbs === '/' ? `/${name}` : `${dirAbs}/${name}`)
          return { name, isFile: st.isFile, isDirectory: st.isDirectory }
        }))
      }
    } catch (error) {
      hadError = true
      stderr += `rg: ${dirDisplay || '.'}: ${error instanceof Error ? error.message : String(error)}\n`
      return
    }
    for (const entry of entries) {
      if (!opts.hidden && entry.name.startsWith('.')) continue
      const childAbs = dirAbs === '/' ? `/${entry.name}` : `${dirAbs}/${entry.name}`
      const childDisplay = dirDisplay === '' ? entry.name : dirDisplay === '/' ? `/${entry.name}` : `${dirDisplay}/${entry.name}`
      if (entry.isDirectory) {
        if (matchesRules(rules, childDisplay, true, hasPositiveFileRule)) {
          await walk(childAbs, childDisplay)
        }
      } else if (entry.isFile) {
        if (matchesRules(rules, childDisplay, false, hasPositiveFileRule)) {
          matches.push({ path: childDisplay, abs: childAbs })
        }
      }
    }
  }

  for (const rawRoot of opts.paths) {
    const absRoot = fs.resolvePath(cwd, rawRoot)
    let st
    try {
      st = await fs.stat(absRoot)
    } catch (error) {
      hadError = true
      stderr += `rg: ${rawRoot}: ${error instanceof Error ? error.message : String(error)}\n`
      continue
    }
    if (st.isFile) {
      matches.push({ path: rawRoot, abs: absRoot })
      continue
    }
    const prefix = rawRoot === '.' || rawRoot === './'
      ? ''
      : rawRoot.length > 1 && rawRoot.endsWith('/') ? rawRoot.slice(0, -1) : rawRoot
    await walk(absRoot, prefix)
  }

  const comparePath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

  if (opts.sort === 'modified') {
    const withTime = await Promise.all(matches.map(async (item) => {
      try { return { ...item, mtimeMs: (await fs.stat(item.abs)).mtime.getTime() } }
      catch { return { ...item, mtimeMs: 0 } }
    }))
    withTime.sort((a, b) => (opts.sortReverse ? b.mtimeMs - a.mtimeMs : a.mtimeMs - b.mtimeMs) || comparePath(a.path, b.path))
    const stdout = withTime.length > 0 ? `${withTime.map(m => m.path).join('\n')}\n` : ''
    return { stdout, stderr, exitCode: hadError ? 2 : withTime.length > 0 ? 0 : 1 }
  }

  if (opts.sort === 'path') {
    matches.sort((a, b) => opts.sortReverse ? comparePath(b.path, a.path) : comparePath(a.path, b.path))
  }
  const stdout = matches.length > 0 ? `${matches.map(m => m.path).join('\n')}\n` : ''
  return { stdout, stderr, exitCode: hadError ? 2 : matches.length > 0 ? 0 : 1 }
}

const quote = (word: string): string => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`

/** Adjust `rg` content-search args for just-bash's built-in `rg` (strip `--no-config`, expand double-star globs). */
function builtinRgArgs(args: readonly string[]): string[] {
  const out: string[] = []
  let afterDash = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (afterDash) { out.push(arg); continue }
    if (arg === '--') { afterDash = true; out.push(arg); continue }
    if (arg === '--no-config') continue
    if (arg === '--sort=modified') { out.push('--sort=path'); continue }
    if (arg === '--sortr=modified') { out.push('--sortr=path'); continue }
    if (arg.startsWith('--glob=') || arg.startsWith('--iglob=')) {
      const eq = arg.indexOf('=')
      const flag = arg.slice(0, eq + 1)
      const pat = arg.slice(eq + 1)
      if (!pat.startsWith('!') && pat.includes('**/')) {
        out.push(`${flag}${pat.replaceAll('**/', '')}`)
      }
      out.push(arg)
      continue
    }
    if ((arg === '-g' || arg === '--glob' || arg === '--iglob') && i + 1 < args.length) {
      const pat = args[++i]!
      if (!pat.startsWith('!') && pat.includes('**/')) {
        out.push(arg, pat.replaceAll('**/', ''))
      }
      out.push(arg, pat)
      continue
    }
    out.push(arg)
  }
  return out
}

function hasFilesFlag(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') return false
    if (arg === '--files') return true
  }
  return false
}

export const rgCommand = defineCommand('rg', async (args, ctx) => {
  if (hasFilesFlag(args)) {
    return await runRgFiles(args, ctx.fs, ctx.cwd)
  }
  const delegate = new Bash({ fs: ctx.fs, cwd: ctx.cwd, env: Object.fromEntries(ctx.env) })
  const script = ['rg', ...builtinRgArgs(args)].map(quote).join(' ')
  const result = await delegate.exec(script, {
    cwd: ctx.cwd,
    stdin: typeof ctx.stdin === 'string' ? ctx.stdin : '',
    signal: ctx.signal,
  })
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode }
})
