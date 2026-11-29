/**
 * `zip`, `unzip`, `gzip`, `gunzip` as just-bash custom commands on fflate (just-bash's own gzip needs
 * node:zlib and its tar is Node-only). Common flags only:
 *   zip [-r] [-q] <out.zip> <paths…>      unzip [-l] [-o] [-q] [-d dir] <in.zip>
 *   gzip [-k] [-d] [-c] <files…>          gunzip [-k] [-c] <files…>
 */
import { gunzipSync, gzipSync, unzipSync, zipSync } from '../../../../../deepseek-harness/node_modules/fflate/esm/browser.js'
import { defineCommand, type IFileSystem } from 'just-bash/browser'

const fail = (stderr: string, exitCode = 1) => ({ stdout: '', stderr, exitCode })
const flagsOf = (args: string[], valued: string[] = []) => {
  const flags = new Set<string>()
  const values: Record<string, string> = {}
  const rest: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!
    if (a.startsWith('-') && a.length > 1) {
      for (const c of a.slice(1)) { if (valued.includes(c)) values[c] = args[++i] ?? ''; else flags.add(c) }
    } else rest.push(a)
  }
  return { flags, values, rest }
}

async function collect(fs: IFileSystem, abs: string, rel: string, recursive: boolean, out: Record<string, Uint8Array>): Promise<void> {
  const st = await fs.stat(abs)
  if (st.isDirectory) {
    if (!recursive) return
    for (const name of await fs.readdir(abs)) await collect(fs, `${abs}/${name}`, `${rel}/${name}`, true, out)
  } else out[rel] = await fs.readFileBuffer(abs)
}

export const zipCommand = defineCommand('zip', async (args, ctx) => {
  const { flags, rest } = flagsOf(args)
  const [archive, ...paths] = rest
  if (archive === undefined || paths.length === 0) return fail('usage: zip [-r] <out.zip> <paths…>\n', 16)
  const entries: Record<string, Uint8Array> = {}
  for (const p of paths) {
    try { await collect(ctx.fs, ctx.fs.resolvePath(ctx.cwd, p), p.replace(/^\.?\/+|\/+$/g, ''), flags.has('r'), entries) } catch { return fail(`zip warning: name not matched: ${p}\n`, 12) }
  }
  const name = archive.endsWith('.zip') ? archive : `${archive}.zip`
  await ctx.fs.writeFile(ctx.fs.resolvePath(ctx.cwd, name), zipSync(entries, { level: 6 }))
  return { stdout: flags.has('q') ? '' : Object.keys(entries).map(e => `  adding: ${e}\n`).join(''), stderr: '', exitCode: 0 }
})

export const unzipCommand = defineCommand('unzip', async (args, ctx) => {
  const { flags, values, rest } = flagsOf(args, ['d'])
  const archive = rest[0]
  if (archive === undefined) return fail('usage: unzip [-l] [-o] [-d dir] <in.zip>\n', 10)
  let entries: Record<string, Uint8Array>
  try { entries = unzipSync(await ctx.fs.readFileBuffer(ctx.fs.resolvePath(ctx.cwd, archive))) } catch (e) { return fail(`unzip: cannot read ${archive}: ${String(e)}\n`, 9) }
  if (flags.has('l')) {
    const lines = Object.entries(entries).map(([n, b]) => `${String(b.byteLength).padStart(9)}  ${n}`)
    return { stdout: `Archive:  ${archive}\n   Length  Name\n${lines.join('\n')}\n`, stderr: '', exitCode: 0 }
  }
  const dest = ctx.fs.resolvePath(ctx.cwd, values.d ?? '.')
  let out = flags.has('q') ? '' : `Archive:  ${archive}\n`
  for (const [name, bytes] of Object.entries(entries)) {
    if (name.split('/').includes('..')) continue
    const target = `${dest}/${name}`.replace(/\/+$/, '')
    if (name.endsWith('/')) { await ctx.fs.mkdir(target, { recursive: true }); continue }
    if (!flags.has('o') && await ctx.fs.exists(target)) continue
    await ctx.fs.mkdir(target.slice(0, target.lastIndexOf('/')), { recursive: true })
    await ctx.fs.writeFile(target, bytes)
    if (!flags.has('q')) out += `  inflating: ${name}\n`
  }
  return { stdout: out, stderr: '', exitCode: 0 }
})

async function gz(args: string[], ctx: Parameters<Parameters<typeof defineCommand>[1]>[1], decompress: boolean) {
  const { flags, rest } = flagsOf(args)
  const undo = decompress || flags.has('d')
  let stdout = ''
  if (rest.length === 0) {
    const input = new TextEncoder().encode(typeof ctx.stdin === 'string' ? ctx.stdin : '')
    return { stdout: new TextDecoder().decode(undo ? gunzipSync(input) : gzipSync(input)), stderr: '', exitCode: 0 }
  }
  for (const f of rest) {
    const path = ctx.fs.resolvePath(ctx.cwd, f)
    try {
      const data = await ctx.fs.readFileBuffer(path)
      const result = undo ? gunzipSync(data) : gzipSync(data)
      if (flags.has('c')) { stdout += new TextDecoder().decode(result); continue }
      await ctx.fs.writeFile(undo ? path.replace(/\.gz$/, '') : `${path}.gz`, result)
      if (!flags.has('k')) await ctx.fs.rm(path)
    } catch (e) { return fail(`${undo ? 'gunzip' : 'gzip'}: ${f}: ${e instanceof Error ? e.message : String(e)}\n`) }
  }
  return { stdout, stderr: '', exitCode: 0 }
}

export const archiveCommands = [
  zipCommand,
  unzipCommand,
  defineCommand('gzip', (args, ctx) => gz(args, ctx, false)),
  defineCommand('gunzip', (args, ctx) => gz(args, ctx, true)),
]
