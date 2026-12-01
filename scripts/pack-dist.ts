/**
 * Post-bundle assembly for dsh-browser (`dist/`):
 * 1. Copies upstream `apps/web/dist` shell assets (minus preview pages and source maps).
 * 2. Packs `dist/vfs/vfs-image.tar.gz` + `dist/vfs/lazy/*.tar.gz` via upstream `webworker-packer`,
 *    including `@dsh-browser/browser-workspace` and optional/connector bundles.
 * 3. Splices the versioned bootstrap script into `dist/index.html`, updates `manifest.webmanifest`,
 *    emits `dist/open-in-app/apps` and Cloudflare Workers `dist/_headers`.
 * 4. Injects the hashed precache manifest into `dist/sw.js` via `workbox-build`.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { injectManifest } from 'workbox-build'

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_REPO = resolve(process.env.DSH_REPO_ROOT ?? join(PROJECT_ROOT, 'vendor/deepseek-harness'))
const DIST_DIR = join(PROJECT_ROOT, 'dist')
const WEB_DIST = join(DSH_REPO, 'apps/web/dist')
const RUNTIME_DIR = join(DSH_REPO, 'packages/experimental/webworker-runtime')
const PACKER_DIR = join(DSH_REPO, 'packages/experimental/webworker-packer')
const PLUGIN_DIR = join(PROJECT_ROOT, 'plugins/browser-workspace')
const LINUX_RUNTIME_DIR = join(PROJECT_ROOT, 'plugins/linux-runtime')

if (!existsSync(WEB_DIST)) {
  throw new Error(`Missing upstream web build at ${WEB_DIST}. Run pnpm run build:artifacts in ${DSH_REPO} first.`)
}

const { IMAGE_FILE_NAME } = await import(join(RUNTIME_DIR, 'src/index.ts')) as { IMAGE_FILE_NAME: string }
const { packageAssetReference } = await import(join(DSH_REPO, 'packages/client/modules/src/assets.ts'))
const { packVfsImage, collectModuleNames } = await import(join(PACKER_DIR, 'src/pack.ts'))
const { IMAGE_ENTRY_SEEDS } = await import(join(PACKER_DIR, 'src/rules.ts')) as { IMAGE_ENTRY_SEEDS: readonly string[] }
const { configTrees, describePack, indexWorkspacePackages, installationManifest } = await import(join(PACKER_DIR, 'src/repository.ts'))
const { bundlePatchPaths, composeEntries, loadOverlayPatches, resolveBundleDir } = await import(join(DSH_REPO, 'packages/boot/app-boot/lib/index.js'))
const { PROFILE_TEMPLATES, OPTIONAL_BUNDLES, CONNECTOR_BUNDLES } = await import(join(DSH_REPO, 'packages/util/official-bundles/lib/index.js'))

interface PythonWheelsConfig {
  readonly packages: readonly string[]
  readonly imports: Readonly<Record<string, { readonly packages: readonly string[]; readonly pyodide: readonly string[] }>>
}

const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf8')) as {
  dependencies: { unkernel: string }
  config: { unpackableBundles: string[]; pythonWheels?: PythonWheelsConfig }
}
const UNPACKABLE_BUNDLES = new Set(pkg.config.unpackableBundles)
const PACKED_OPTIONAL_BUNDLES: readonly string[] = [...OPTIONAL_BUNDLES, ...CONNECTOR_BUNDLES]
  .filter((bundle: string) => !UNPACKABLE_BUNDLES.has(bundle))

const BROWSER_PLATFORM_CONFIG: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'session-persistence-jsonl': { compression: 'none' },
  'web': { fetchProvider: 'deepseek-fetch-api' },
}

function findRow(rows: unknown, id: string): { config?: unknown } | undefined {
  if (!Array.isArray(rows)) return undefined
  for (const row of rows as Array<{ id?: unknown; config?: unknown }>) {
    if (row.id === id) return row
    const nested = findRow(row.config, id)
    if (nested !== undefined) return nested
  }
  return undefined
}

function readBundlePatches(bundle: string) {
  const cliDir = join(DSH_REPO, 'apps/cli')
  const manifest = join(cliDir, 'package.json')
  const dir = resolveBundleDir('dsh-browser-build', bundle, manifest, cliDir)
  const declaration = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
    dsh?: { bundle?: Parameters<typeof bundlePatchPaths>[1] }
  }).dsh?.bundle
  if (declaration === undefined) throw new Error(`Bundle ${bundle} declares no dsh.bundle`)
  return bundlePatchPaths(dir, declaration).flatMap((file: string) => loadOverlayPatches('dsh-browser-build', file))
}

function removeSourceMaps(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) removeSourceMaps(full)
    else if (entry.name.endsWith('.map')) rmSync(full)
  }
}

// 1. Copy upstream web shell assets into dist/ (preserving dist/dsh-browser and dist/sw.js built by tsdown)
console.log('[1/3] Copying upstream web shell assets...')
mkdirSync(DIST_DIR, { recursive: true })
for (const entry of readdirSync(WEB_DIST, { withFileTypes: true })) {
  if (entry.name === 'preview' || entry.name === 'preview.html') continue
  cpSync(join(WEB_DIST, entry.name), join(DIST_DIR, entry.name), { recursive: true })
}
removeSourceMaps(DIST_DIR)

// 2. Pack browser-trimmed VFS image + lazy chunk archives
console.log('[2/3] Packing browser-trimmed VFS image...')
const pluginManifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8')) as { name: string }
const linuxRuntimeManifest = JSON.parse(readFileSync(join(LINUX_RUNTIME_DIR, 'package.json'), 'utf8')) as { name: string }
const webTemplate = PROFILE_TEMPLATES.web
const bundles = [...new Set([...webTemplate.bundles, ...PACKED_OPTIONAL_BUNDLES])]
const rosterSet = new Set<string>([...bundles, pluginManifest.name, linuxRuntimeManifest.name])
for (const bundle of bundles) collectModuleNames(readBundlePatches(bundle), rosterSet)

const composedBase = composeEntries([webTemplate.bundles.flatMap((b: string) => readBundlePatches(b))])
const homePatch = [
  ...Object.entries(BROWSER_PLATFORM_CONFIG).flatMap(([id, fields]) => {
    const row = findRow(composedBase, id)
    if (row === undefined) return []
    const config = typeof row.config === 'object' && row.config !== null && !Array.isArray(row.config) ? row.config : {}
    return [{ id, config: { ...config, ...fields } }]
  }),
  { insert: [{ id: 'dsh-browser-workspace', name: pluginManifest.name }] },
]
const workspaces = indexWorkspacePackages(DSH_REPO) as Map<string, string>
workspaces.set(pluginManifest.name, PLUGIN_DIR)
workspaces.set(linuxRuntimeManifest.name, LINUX_RUNTIME_DIR)

const pageAssets: { url: string; revision: null }[] = []
const packResult = packVfsImage({
  profile: 'web',
  roster: [...rosterSet],
  emitPageAsset(packageName: string, assetPath: string, bytes: Uint8Array) {
    const target = join(DIST_DIR, 'plugins', packageName, 'assets', assetPath)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, bytes)
    pageAssets.push({ url: packageAssetReference(packageName, assetPath), revision: null })
  },
  installation: installationManifest(DSH_REPO),
  workspaces,
  resolveFrom: DSH_REPO,
  configTrees: configTrees(DSH_REPO),
  homePatch,
  entries: [...IMAGE_ENTRY_SEEDS, '@xterm/headless', '@xterm/addon-serialize'],
})
if (packResult.missing.length > 0) {
  throw new Error(`VFS pack left ${String(packResult.missing.length)} unresolved dependencies:\n${packResult.missing.join('\n')}`)
}

const vfsDir = join(DIST_DIR, 'vfs')
mkdirSync(vfsDir, { recursive: true })
const imageOut = join(vfsDir, IMAGE_FILE_NAME)
writeFileSync(imageOut, packResult.image)
for (const archive of packResult.lazyArchives) {
  const archivePath = join(vfsDir, archive.name)
  mkdirSync(dirname(archivePath), { recursive: true })
  writeFileSync(archivePath, archive.image)
}
process.stdout.write(describePack(packResult, DSH_REPO, imageOut).join('\n'))

// 3. Populate lazy Python wheels in dist/wheels/ (outside VFS & SW precache so cold boot pays 0 KB)
async function packPythonWheels(config: PythonWheelsConfig | undefined): Promise<void> {
  if (config === undefined || config.packages.length === 0) return
  const cacheDir = join(PROJECT_ROOT, 'node_modules/.cache/dsh-wheels')
  const wheelsDir = join(DIST_DIR, 'wheels')
  mkdirSync(cacheDir, { recursive: true })
  mkdirSync(wheelsDir, { recursive: true })
  const indexPath = join(cacheDir, 'index.json')
  const cacheIndex: Record<string, string> = existsSync(indexPath)
    ? JSON.parse(readFileSync(indexPath, 'utf8')) as Record<string, string>
    : {}
  const resolved: Record<string, string> = {}
  let totalBytes = 0

  await Promise.all(config.packages.map(async (name) => {
    let filename = cacheIndex[name]
    if (filename === undefined || !existsSync(join(cacheDir, filename))) {
      const metaRes = await fetch(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`)
      if (!metaRes.ok) throw new Error(`Failed to query PyPI for ${name}: HTTP ${String(metaRes.status)}`)
      const meta = await metaRes.json() as { urls: Array<{ packagetype: string; filename: string; url: string }> }
      const whl = meta.urls.find(u => u.packagetype === 'bdist_wheel' && u.filename.endsWith('none-any.whl'))
      if (whl === undefined) throw new Error(`No pure-Python wheel found on PyPI for ${name}`)
      const whlRes = await fetch(whl.url)
      if (!whlRes.ok) throw new Error(`Failed to download ${whl.filename}: HTTP ${String(whlRes.status)}`)
      const bytes = new Uint8Array(await whlRes.arrayBuffer())
      filename = whl.filename
      writeFileSync(join(cacheDir, filename), bytes)
      cacheIndex[name] = filename
    }
    const bytes = readFileSync(join(cacheDir, filename))
    writeFileSync(join(wheelsDir, filename), bytes)
    resolved[name] = filename
    totalBytes += bytes.byteLength
  }))

  writeFileSync(indexPath, `${JSON.stringify(cacheIndex, null, 2)}\n`)
  const normalizePkg = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, '-')
  const imports: Record<string, { wheels: string[]; pyodide: readonly string[] }> = {}
  const packages: Record<string, { wheels: string[]; pyodide: readonly string[] }> = {}
  for (const [imp, spec] of Object.entries(config.imports)) {
    const entry = { wheels: spec.packages.map(p => resolved[p]!), pyodide: spec.pyodide }
    imports[imp] = entry
    const primary = spec.packages.at(-1)
    if (primary !== undefined) packages[normalizePkg(primary)] = entry
  }
  const manifest = { imports, packages }
  writeFileSync(join(wheelsDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`      lazy python wheels: ${String(config.packages.length)} wheels (${(totalBytes / 1048576).toFixed(2)} MB) → dist/wheels/`)
}

await packPythonWheels(pkg.config.pythonWheels)

// 3b. Emit stripped UP unkernel.wasm and cached Alpine distro image (outside SW precache)
async function packLinuxVmAssets(unkernelVersion: string): Promise<void> {
  const { withoutSmpPatch } = await import(join(PROJECT_ROOT, 'vendor/unkernel/js/core/kpatch.ts')) as {
    withoutSmpPatch: (bundle: Uint8Array) => Uint8Array
  }
  const vmDir = join(DIST_DIR, 'vm')
  const distrosDir = join(DIST_DIR, 'distros')
  mkdirSync(vmDir, { recursive: true })
  mkdirSync(distrosDir, { recursive: true })

  const rawKernel = readFileSync(join(PROJECT_ROOT, 'node_modules/unkernel/dist/unkernel.wasm'))
  const upKernel = withoutSmpPatch(new Uint8Array(rawKernel.buffer, rawKernel.byteOffset, rawKernel.byteLength))
  writeFileSync(join(vmDir, 'unkernel.wasm'), upKernel)

  const tag = `v${unkernelVersion.replace(/^[^0-9]*/, '')}`
  const cacheDir = join(PROJECT_ROOT, 'node_modules/.cache/dsh-vm', tag)
  mkdirSync(cacheDir, { recursive: true })
  const alpineCache = join(cacheDir, 'alpine.erofs')
  if (!existsSync(alpineCache)) {
    const url = `https://github.com/pithings/unkernel/releases/download/${tag}/alpine.erofs`
    const res = await fetch(url)
    if (!res.ok) throw new Error(`Failed to download ${url}: HTTP ${String(res.status)}`)
    writeFileSync(alpineCache, new Uint8Array(await res.arrayBuffer()))
  }

  // Cross-compile static aarch64 musl `dsh-fsd` from src/guest/dsh-fsd.c (cached by source SHA-256).
  const fsdSrc = join(PROJECT_ROOT, 'src/guest/dsh-fsd.c')
  const fsdHash = createHash('sha256').update(readFileSync(fsdSrc)).digest('hex').slice(0, 16)
  const fsdCacheDir = join(PROJECT_ROOT, 'node_modules/.cache/dsh-vm/fsd')
  mkdirSync(fsdCacheDir, { recursive: true })
  const fsdCached = join(fsdCacheDir, `dsh-fsd-${fsdHash}`)
  if (!existsSync(fsdCached)) {
    const zigBin = process.env.ZIG ?? 'zig'
    execFileSync(
      zigBin,
      ['cc', '-target', 'aarch64-linux-musl', '-mcpu=generic', '-static', '-O2', '-s', '-Wall', '-Wextra', '-Werror', '-o', fsdCached, fsdSrc],
      { stdio: 'inherit' },
    )
  }

  // Build or reuse pre-baked Alpine EROFS containing `/usr/local/bin/dsh-fsd`, agent CLI tools,
  // `bubblewrap`, and Python office/data libraries.
  const { ensureCustomAlpineErofs } = await import('./build-alpine-erofs.ts')
  const customImage = await ensureCustomAlpineErofs({
    projectRoot: PROJECT_ROOT,
    kernelWasmPath: join(vmDir, 'unkernel.wasm'),
    stockAlpinePath: alpineCache,
    fsdBinaryPath: fsdCached,
  })
  copyFileSync(customImage.erofsPath, join(distrosDir, 'alpine.erofs'))
  const fsdSize = readFileSync(fsdCached).byteLength
  console.log(
    `      linux vm assets: unkernel.wasm UP (${(upKernel.byteLength / 1048576).toFixed(2)} MB, stripped from ${(rawKernel.byteLength / 1048576).toFixed(2)} MB) → dist/vm/, ${customImage.imageId}.erofs (${(customImage.sizeBytes / 1048576).toFixed(2)} MB, dsh-fsd ${(fsdSize / 1024).toFixed(1)} KiB baked in, cached=${String(customImage.cached)}) → dist/distros/alpine.erofs`,
  )
}

await packLinuxVmAssets(pkg.dependencies.unkernel)

// 4. Emit PWA index.html, manifest.webmanifest, _headers, open-in-app/apps & Workbox sw.js
console.log('[3/3] Emitting index.html, manifest.webmanifest, _headers, and Workbox sw.js...')
const outAssetDir = join(DIST_DIR, 'dsh-browser')
const buildDigest = createHash('sha256')
  .update(readFileSync(imageOut))
  .update(readFileSync(join(outAssetDir, 'worker.js')))
  .update(readFileSync(join(outAssetDir, 'bootstrap.js')))
  .digest('hex')
  .slice(0, 12)
const versioned = (path: string): string => `${path}?v=${buildDigest}`

let html = readFileSync(join(DIST_DIR, 'index.html'), 'utf8')
html = html.replace(/<title>[^<]*<\/title>/, '<title>DeepSeek Harness</title>')
html = html.replace(
  '<meta name="viewport" content="width=device-width, initial-scale=1" />',
  '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />\n    <meta name="apple-mobile-web-app-capable" content="yes" />\n    <meta name="apple-mobile-web-app-status-bar-style" content="default" />\n    <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" />\n    <meta name="theme-color" content="#151517" media="(prefers-color-scheme: dark)" />',
)
const anchor = html.indexOf('<script type="module"')
if (anchor === -1) throw new Error('index.html missing module script entry tag')
html = `${html.slice(0, anchor)}<script type="module" crossorigin src="${versioned('./dsh-browser/bootstrap.js')}"></script>${html.slice(anchor)}`
const bootScreen = readFileSync(join(PROJECT_ROOT, 'src/page/boot-screen.html'), 'utf8')
const whaleAtlas = pageAssets.find(asset => asset.url.startsWith('plugins/@deepseek-ai/dsh-client-ui-brand-official/assets/breach-atlas-'))
if (whaleAtlas === undefined) throw new Error('home whale atlas was not published as a page asset')
// The boot screen is static HTML shown before any client code runs, so upstream's wordmark is rendered once here.
const primitivesDir = join(DSH_REPO, 'packages/client/ui-primitives')
const requireFromPrimitives = createRequire(join(primitivesDir, 'package.json'))
const React = requireFromPrimitives('react') as { createElement: (type: unknown, props: object) => unknown }
const { renderToStaticMarkup } = requireFromPrimitives('react-dom/server') as { renderToStaticMarkup: (element: unknown) => string }
Object.assign(globalThis, { React }) // tsx compiles the vendored TSX with the classic `React.createElement` runtime.
const { BrandWordmark } = await import(join(primitivesDir, 'src/client/BrandWordmark.tsx'))
html = html.replace('<body>', '<body>' + bootScreen
  .replace('BRAND_WORDMARK', renderToStaticMarkup(React.createElement(BrandWordmark, { size: 28 })))
  .replace('IMAGE_BYTES', String(packResult.image.byteLength))
  .replace('WHALE_ATLAS', whaleAtlas.url))
writeFileSync(join(DIST_DIR, 'index.html'), html)

const manifestPath = join(DIST_DIR, 'manifest.webmanifest')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
manifest.id = './'
manifest.start_url = './'
manifest.scope = './'
manifest.display = 'standalone'
manifest.description = 'DeepSeek Harness running 100% in your browser with offline PWA support and persistent OPFS workspace.'
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

mkdirSync(join(DIST_DIR, 'open-in-app'), { recursive: true })
writeFileSync(join(DIST_DIR, 'open-in-app/apps'), JSON.stringify({ apps: [] }))

writeFileSync(join(DIST_DIR, '_headers'), `/
  Cache-Control: no-cache

/index.html
  Cache-Control: no-cache

/sw.js
  Cache-Control: no-cache

/assets/*
  Cache-Control: public, max-age=31536000, immutable

/vfs/*.tar.gz
  Content-Type: application/gzip

/wheels/*.whl
  Cache-Control: public, max-age=31536000, immutable
  Content-Type: application/octet-stream

/vm/*.wasm
  Cache-Control: no-cache
  Content-Type: application/wasm

/distros/*.erofs
  Accept-Ranges: bytes
  Cache-Control: no-cache
  Content-Type: application/octet-stream

/open-in-app/apps
  Content-Type: application/json; charset=utf-8
`)

const swPath = join(DIST_DIR, 'sw.js')
const { count, size, warnings } = await injectManifest({
  swSrc: swPath,
  swDest: swPath,
  globDirectory: DIST_DIR,
  globPatterns: [
    'index.html',
    'manifest.webmanifest',
    '*.png',
    '*.svg',
    'assets/**/*.{js,css,woff2,svg,png}',
  ],
  globIgnores: ['assets/langs/**'],
  additionalManifestEntries: [
    ...pageAssets,
    { url: './', revision: buildDigest },
    { url: versioned('./dsh-browser/bootstrap.js'), revision: null },
    { url: versioned('./dsh-browser/worker.js'), revision: null },
    { url: versioned(`./vfs/${IMAGE_FILE_NAME}`), revision: null },
  ],
  maximumFileSizeToCacheInBytes: 32 * 1024 * 1024,
})
for (const w of warnings) console.warn('[workbox]', w)
console.log(`      workbox precache: ${String(count)} entries (${(size / 1048576).toFixed(2)} MB)`)
console.log(`\nBuild complete (${buildDigest}) → ${DIST_DIR}`)
