// Publish the verified Alpine delta as independently installable native guest packages.
// Only the small list of launchers and system symlinks is needed at VM boot.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PythonPackages, PythonGroup } from '../src/shared/protocol.ts'

export function packPython(fsck: string, core: string, layer: string, dest: string): PythonPackages {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-python-'))
  try {
    for (const [name, file] of [['core', core], ['delta', layer]]) {
      execFileSync(fsck, ['--no-preserve-owner', '--preserve-perms', `--extract=${tmp}/${name}`, file])
    }
    const tree = join(tmp, 'delta')
    const stdlib = readdirSync(join(tree, 'usr/lib')).find(name => /^python3\.\d+$/.test(name))!
    const site = `usr/lib/${stdlib}/site-packages`
    const modules = readdirSync(join(tree, site)).map(p => p.split('.')[0]).filter(p => /^[a-zA-Z_]\w*$/.test(p))
    const hook = `
import sys
class _BundledPackages:
    def find_spec(self, name, path=None, target=None):
        if name not in ${JSON.stringify([...new Set(modules)])}:
            return None
        import os
        if not os.path.isdir('/run/dsh-tools/packages'):
            import subprocess
            subprocess.run(['/run/kw/bin/dsh-prepare', 'packages'], check=True)
        if name in ('matplotlib', 'seaborn') and not os.path.isdir('/run/dsh-tools/documents'):
            import subprocess
            subprocess.run(['/run/kw/bin/dsh-prepare', 'documents'], check=True)
        if '/${site}' not in sys.path:
            import site
            site.addsitedir('/${site}')
        return None
sys.meta_path.insert(0, _BundledPackages())
`
    const hookPath = join(tree, 'usr/lib', stdlib, 'sitecustomize.py')
    if (existsSync(hookPath)) throw new Error('Python delta already has a sitecustomize module')
    writeFileSync(hookPath, hook)
    utimesSync(hookPath, 0, 0)
    const lists: Record<PythonGroup, string[]> = { python: [], packages: [], documents: [] }
    const links: PythonPackages['links'] = []
    const commands: PythonPackages['commands'] = {}
    function group(path: string): PythonGroup {
      if (path.startsWith(site + '/') || /\/lib(openblas|gfortran)/.test(path)) return 'packages'
      if (path.startsWith('etc/fonts') || path.startsWith('usr/share/') || /\/lib(poppler|fontconfig)/.test(path)
        || /^usr\/bin\/(pdf|fc-)/.test(path)) return 'documents'
      if (path.startsWith('usr/bin/') && !/^usr\/bin\/(python|pydoc)/.test(path)) return 'packages'
      return 'python'
    }
    function walk(path: string): Set<PythonGroup> {
      const stat = lstatSync(join(tree, path))
      if (!stat.isDirectory()) {
        const owner = group(path)
        lists[owner].push(path)
        if (path.startsWith('usr/bin/')) commands[path.slice(8)] = owner
        else if (!existsSync(join(tmp, 'core', path))) links.push([owner, path])
        return new Set([owner])
      }
      const start = links.length
      const owners = new Set<PythonGroup>()
      for (const name of readdirSync(join(tree, path)).sort()) {
        for (const owner of walk(path + '/' + name)) owners.add(owner)
      }
      if (owners.size === 1 && !existsSync(join(tmp, 'core', path)) && !path.startsWith('usr/bin')) {
        links.splice(start, links.length - start, [[...owners][0]!, path])
      }
      return owners
    }
    walk('usr')
    walk('etc')
    const packs = {} as PythonPackages['packs']
    for (const owner of Object.keys(lists) as PythonGroup[]) {
      const list = join(tmp, owner + '.list')
      writeFileSync(list, lists[owner].join('\0') + '\0')
      const file = join(tmp, owner + '.tar.gz')
      execFileSync('tar', ['--format=gnutar', '-czf', file, '-C', tree, '--null', '-T', list], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
      const data = readFileSync(file)
      const hash = createHash('sha256').update(data).digest('hex')
      const url = `python/${owner}.${hash.slice(0, 16)}.tar.gz`
      mkdirSync(join(dest, 'python'), { recursive: true })
      writeFileSync(join(dest, url), data)
      packs[owner] = { url, bytes: data.length, sha256: hash }
    }
    return { links, commands, packs }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
