// Publish the verified Alpine delta as independently installable native guest packages.
// Only the small list of launchers and system symlinks is needed at VM boot.
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PackagePaths } from '../src/shared/protocol.ts'

export const packageNames = ['python', 'python-packages', 'poppler-utils', 'fonts'] as const
type PackageName = typeof packageNames[number]

export function packPython(fsck: string, core: string, layer: string, dest: string, opencv: string): Record<string, PackagePaths> {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-python-'))
  try {
    for (const [name, file] of [['core', core], ['delta', layer]]) {
      execFileSync(fsck, ['--no-preserve-owner', '--preserve-perms', `--extract=${tmp}/${name}`, file])
    }
    const tree = join(tmp, 'delta')
    // Discover cv2 with the other site packages so the same import hook installs it.
    execFileSync('tar', ['-xzf', opencv, '-C', tree])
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
        if not os.path.isdir('/run/dsh-tools/python-packages'):
            import subprocess
            subprocess.run(['/run/kw/bin/dsh-prepare', 'python-packages'], check=True)
        if name in ('matplotlib', 'seaborn'):
            import subprocess
            for package in ('poppler-utils', 'fonts'):
                if not os.path.isdir('/run/dsh-tools/' + package):
                    subprocess.run(['/run/kw/bin/dsh-prepare', package], check=True)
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
    const lists: Record<PackageName, string[]> = { python: [], 'python-packages': [], 'poppler-utils': [], fonts: [] }
    const links: [PackageName, string][] = []
    const paths: Record<string, PackagePaths> = Object.fromEntries(packageNames.map(name => [name, { commands: [], links: [] }]))
    function group(path: string): PackageName {
      if (path.startsWith('usr/share/fonts/dsh/')) return 'fonts'
      if (path.startsWith(site + '/') || /\/lib(openblas|gfortran)/.test(path)) return 'python-packages'
      if (path.startsWith('etc/fonts') || path.startsWith('usr/share/') || /\/lib(poppler|fontconfig)/.test(path)
        || /^usr\/bin\/(pdf|fc-)/.test(path)) return 'poppler-utils'
      if (path.startsWith('usr/bin/') && !/^usr\/bin\/(python|pydoc)/.test(path)) return 'python-packages'
      return 'python'
    }
    function walk(path: string): Set<PackageName> {
      const stat = lstatSync(join(tree, path))
      if (!stat.isDirectory()) {
        const owner = group(path)
        lists[owner].push(path)
        if (path.startsWith('usr/bin/')) paths[owner].commands.push(path.slice(8))
        else if (!existsSync(join(tmp, 'core', path))) links.push([owner, path])
        return new Set([owner])
      }
      const start = links.length
      const owners = new Set<PackageName>()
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
    for (const owner of packageNames) {
      const list = join(tmp, owner + '.list')
      writeFileSync(list, lists[owner].join('\0') + '\0')
      const file = join(dest, owner + '.tar.gz')
      execFileSync('tar', [owner === 'fonts' ? '--format=ustar' : '--format=gnutar', '-czf', file, '-C', tree, '--null', '-T', list], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
    }
    for (const [owner, path] of links) paths[owner].links.push(path)
    return paths
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
