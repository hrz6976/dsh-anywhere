import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { readTarGzArchive } from '../../src/worker/vm/tar-gz.ts'
import { officialBundleInstallTarget } from '../../vendor/deepseek-harness/packages/boot/plugin-manager/src/official-install-target.ts'

const dist = resolve(import.meta.dirname, '../../dist')
const installationEntry = 'node_modules/@deepseek-ai/dsh/package.json'

it('packs the installation manifest without workspace: specs so official bundles resolve to registry targets', async () => {
  const image = readdirSync(dist).find(name => /^vfs-image\.[a-f0-9]+\.tar\.gz$/.test(name))
  expect(image).toBeDefined()
  const entries = await readTarGzArchive(
    pathToFileURL(join(dist, image!)).href,
    undefined,
    name => name === installationEntry,
  )
  const raw = entries?.get(installationEntry)
  expect(raw).toBeDefined()
  const manifest = JSON.parse(new TextDecoder().decode(raw)) as {
    name?: string
    version?: string
    dependencies?: Record<string, string>
  }
  expect(manifest.name).toBe('@deepseek-ai/dsh')
  expect(manifest.version).toBeTruthy()
  const deps = manifest.dependencies ?? {}
  const workspaceDeps = Object.entries(deps).filter(([, spec]) => spec.startsWith('workspace:'))
  expect(workspaceDeps).toEqual([])
  expect(deps['@deepseek-ai/dsh-base']).toBe(manifest.version)
  expect(deps['@deepseek-ai/cordis']).toMatch(/^~\d+\.\d+\.\d+/)
  expect(deps.commander).toBeTruthy()

  const temp = mkdtempSync(join(tmpdir(), 'dsh-packed-install-'))
  try {
    const anchor = join(temp, 'opt/dsh', installationEntry)
    mkdirSync(join(temp, 'opt/dsh/node_modules/@deepseek-ai/dsh'), { recursive: true })
    writeFileSync(anchor, raw!)
    for (const bundle of ['@deepseek-ai/dsh-subagent-codex', '@deepseek-ai/dsh-subagent-claude-code']) {
      expect(officialBundleInstallTarget(bundle, anchor, manifest.version!))
        .toEqual({ spec: `${bundle}@${manifest.version!}`, version: manifest.version! })
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
