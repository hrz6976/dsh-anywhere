/**
 * Build the portable `prebuilds/connectors.tar.gz` lazy guest package containing
 * statically linked AArch64 Linux binaries for Feishu (`lark-cli`) and WeCom (`wecom-cli`).
 *
 * Versions are read directly from the vendored `deepseek-harness` connector manifests,
 * and `lark-cli` is verified against `@larksuite/cli/checksums.txt`.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const CONNECTOR_COMMANDS = ['lark-cli', 'wecom-cli'] as const

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function fetchFirst(urls: readonly string[], label: string): Promise<Uint8Array> {
  const errors: string[] = []
  for (const url of urls) {
    try {
      const res = await fetch(url)
      if (!res.ok) {
        errors.push(`${url}: HTTP ${res.status}`)
        continue
      }
      return new Uint8Array(await res.arrayBuffer())
    } catch (error) {
      errors.push(`${url}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(`Failed to download ${label}:\n${errors.join('\n')}`)
}

function resolveConnectorVersions(dshRepo: string): {
  larkVersion: string
  larkSha256: string | undefined
  wecomVersion: string
} {
  const feishuPkgPath = join(dshRepo, 'packages/connector/feishu/package.json')
  const wecomPkgPath = join(dshRepo, 'packages/connector/wecom/package.json')
  const feishuPkg = JSON.parse(readFileSync(feishuPkgPath, 'utf8')) as { dependencies?: Record<string, string> }
  const wecomPkg = JSON.parse(readFileSync(wecomPkgPath, 'utf8')) as { dependencies?: Record<string, string> }

  const larkVersion = (feishuPkg.dependencies?.['@larksuite/cli'] ?? '').replace(/^[\^~]/, '')
  const wecomVersion = (wecomPkg.dependencies?.['@wecom/cli'] ?? '').replace(/^[\^~]/, '')
  if (!larkVersion) throw new Error(`Missing @larksuite/cli version in ${feishuPkgPath}`)
  if (!wecomVersion) throw new Error(`Missing @wecom/cli version in ${wecomPkgPath}`)

  let larkSha256: string | undefined
  try {
    const req = createRequire(feishuPkgPath)
    const larkDir = dirname(req.resolve('@larksuite/cli/package.json'))
    const checksums = readFileSync(join(larkDir, 'checksums.txt'), 'utf8')
    const target = `lark-cli-${larkVersion}-linux-arm64.tar.gz`
    const line = checksums.split('\n').find(l => l.trim().endsWith(`  ${target}`) || l.trim().endsWith(` ${target}`))
    if (line !== undefined) larkSha256 = line.trim().split(/\s+/)[0]
  } catch {
    // Optional if node_modules isn't installed in dshRepo; still downloads the pinned version.
  }

  return { larkVersion, larkSha256, wecomVersion }
}

export async function buildConnectorsPrebuild(projectRoot: string, dshRepo: string): Promise<string> {
  const prebuildsDir = join(projectRoot, 'prebuilds')
  mkdirSync(prebuildsDir, { recursive: true })
  const outPath = join(prebuildsDir, 'connectors.tar.gz')

  const { larkVersion, larkSha256, wecomVersion } = resolveConnectorVersions(dshRepo)
  const larkArchive = `lark-cli-${larkVersion}-linux-arm64.tar.gz`
  const wecomArchive = `cli-linux-arm64-${wecomVersion}.tgz`

  console.log(`Packing connectors.tar.gz (lark-cli ${larkVersion}, wecom-cli ${wecomVersion})...`)
  const [larkBytes, wecomBytes] = await Promise.all([
    fetchFirst([
      `https://registry.npmmirror.com/-/binary/lark-cli/v${larkVersion}/${larkArchive}`,
      `https://github.com/larksuite/cli/releases/download/v${larkVersion}/${larkArchive}`,
    ], larkArchive),
    fetchFirst([
      `https://registry.npmmirror.com/@wecom/cli-linux-arm64/-/${wecomArchive}`,
      `https://registry.npmjs.org/@wecom/cli-linux-arm64/-/${wecomArchive}`,
    ], wecomArchive),
  ])

  if (larkSha256 !== undefined) {
    const actual = sha256(larkBytes)
    if (actual !== larkSha256) {
      throw new Error(`${larkArchive}: SHA-256 mismatch (expected ${larkSha256}, got ${actual})`)
    }
  }

  const tmp = mkdtempSync(join(prebuildsDir, '.connectors-'))
  try {
    const larkTgz = join(tmp, 'lark.tar.gz')
    const wecomTgz = join(tmp, 'wecom.tgz')
    const stage = join(tmp, 'stage')
    const binDir = join(stage, 'usr/bin')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(larkTgz, larkBytes)
    writeFileSync(wecomTgz, wecomBytes)

    execFileSync('tar', ['-xzf', larkTgz, '-C', binDir, 'lark-cli'])
    execFileSync('tar', ['-xzf', wecomTgz, '-C', tmp, 'package/bin/wecom-cli'])
    renameSync(join(tmp, 'package/bin/wecom-cli'), join(binDir, 'wecom-cli'))
    chmodSync(join(binDir, 'lark-cli'), 0o755)
    chmodSync(join(binDir, 'wecom-cli'), 0o755)

    const stagedOut = join(tmp, 'connectors.tar.gz')
    execFileSync('tar', ['-czf', stagedOut, '-C', stage, 'usr/bin/lark-cli', 'usr/bin/wecom-cli'])
    renameSync(stagedOut, outPath)
    const finalBytes = readFileSync(outPath)
    console.log(`Built ${outPath} (${(finalBytes.byteLength / 1048576).toFixed(2)} MB, sha256 ${sha256(finalBytes).slice(0, 16)})`)
    return outPath
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

export async function ensureConnectorsPrebuild(projectRoot: string, dshRepo: string): Promise<string> {
  const outPath = join(projectRoot, 'prebuilds', 'connectors.tar.gz')
  if (existsSync(outPath)) return outPath
  return await buildConnectorsPrebuild(projectRoot, dshRepo)
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const projectRoot = resolve(import.meta.dirname, '..')
  const dshRepo = resolve(process.env.DSH_REPO_ROOT ?? join(projectRoot, 'vendor/deepseek-harness'))
  await buildConnectorsPrebuild(projectRoot, dshRepo)
}
