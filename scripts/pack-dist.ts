/**
 * Post-bundle assembly for dsh-browser (`dist/`):
 * 1. Copies upstream `apps/web/dist` shell assets (minus preview pages and source maps).
 * 2. Packs `dist/vfs/vfs-image.<hash>.tar.gz` + `dist/vfs/lazy/*.tar.gz` via upstream `webworker-packer`,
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
import { packPython } from './pack-python.ts'
import { injectManifest } from 'workbox-build'

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_REPO = resolve(process.env.DSH_REPO_ROOT ?? join(PROJECT_ROOT, 'vendor/deepseek-harness'))
const DIST_DIR = join(PROJECT_ROOT, 'dist')
const WEB_DIST = join(DSH_REPO, 'apps/web/dist')
const PACKER_DIR = join(DSH_REPO, 'packages/experimental/webworker-packer')
const PLUGIN_DIR = join(PROJECT_ROOT, 'plugins/browser-workspace')
const LINUX_RUNTIME_DIR = join(PROJECT_ROOT, 'plugins/linux-runtime')

if (!existsSync(WEB_DIST)) {
  throw new Error(`Missing upstream web build at ${WEB_DIST}. Run pnpm run build:artifacts in ${DSH_REPO} first.`)
}

const { packageAssetReference } = await import(join(DSH_REPO, 'packages/client/modules/src/assets.ts'))
const { packVfsImage, collectModuleNames } = await import(join(PACKER_DIR, 'src/pack.ts'))
const { IMAGE_ENTRY_SEEDS } = await import(join(PACKER_DIR, 'src/rules.ts')) as { IMAGE_ENTRY_SEEDS: readonly string[] }
const { configTrees, describePack, indexWorkspacePackages, installationManifest } = await import(join(PACKER_DIR, 'src/repository.ts'))
const { bundlePatchPaths, composeEntries, loadOverlayPatches, resolveBundleDir } = await import(join(DSH_REPO, 'packages/boot/app-boot/lib/index.js'))
const { PROFILE_TEMPLATES, OPTIONAL_BUNDLES, CONNECTOR_BUNDLES } = await import(join(DSH_REPO, 'packages/util/official-bundles/lib/index.js'))

const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf8')) as {
  dependencies: { unkernel: string }
  config: { unpackableBundles: string[] }
}
const UNPACKABLE_BUNDLES = new Set(pkg.config.unpackableBundles)
const PACKED_OPTIONAL_BUNDLES: readonly string[] = [...OPTIONAL_BUNDLES, ...CONNECTOR_BUNDLES]
  .filter((bundle: string) => !UNPACKABLE_BUNDLES.has(bundle))

const BROWSER_PLATFORM_CONFIG: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'session-persistence-jsonl': { compression: 'none' },
  'sandbox-policy': { workspaceRoot: '/workspaces/default' },
  'office-kit': { outputDirectory: '/tmp/dsh-guest/office-kit/outputs' },
  'spill-local': { root: '/tmp/dsh-guest/spills' },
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
  { id: 'subprocess', disabled: true },
  { id: 'sandbox', disabled: true },
  { id: 'fs-sandbox', disabled: true },
  {
    insert: [
      { id: 'dsh-browser-linux-runtime', name: linuxRuntimeManifest.name },
      { id: 'dsh-browser-workspace', name: pluginManifest.name },
    ],
  },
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
const imageName = `vfs-image.${createHash('sha256').update(packResult.image).digest('hex').slice(0, 16)}.tar.gz`
const imageOut = join(vfsDir, imageName)
writeFileSync(imageOut, packResult.image)
for (const archive of packResult.lazyArchives) {
  const archivePath = join(vfsDir, archive.name)
  mkdirSync(dirname(archivePath), { recursive: true })
  writeFileSync(archivePath, archive.image)
}
process.stdout.write(describePack(packResult, DSH_REPO, imageOut).join('\n'))

// 3. Emit stripped UP unkernel.wasm, content-hashed core EROFS in Static Assets, and on-demand Python packages
async function packLinuxVmAssets(unkernelVersion: string): Promise<number> {
  const {
    buildUpKernelWasm,
    ensureLayeredAlpineErofs,
    ensureGuestFsdBinary, ensureHostErofsTools,
    ensureStockAlpineErofs,
  } = await import('./build-alpine-erofs.ts')

  const vmDir = join(DIST_DIR, 'vm')
  const distrosDir = join(DIST_DIR, 'distros')
  mkdirSync(vmDir, { recursive: true })
  mkdirSync(distrosDir, { recursive: true })

  const { upKernel, rawByteLength } = await buildUpKernelWasm(PROJECT_ROOT)
  const kernelName = `unkernel.${createHash('sha256').update(upKernel).digest('hex').slice(0, 12)}.wasm`
  const kernelWasmPath = join(vmDir, kernelName)
  writeFileSync(kernelWasmPath, upKernel)

  const epoxyJsSrc = fileURLToPath(import.meta.resolve('@mercuryworkshop/epoxy-tls/minimal-epoxy'))
  const epoxyWasmSrc = join(dirname(epoxyJsSrc), 'epoxy.wasm')
  copyFileSync(epoxyWasmSrc, join(vmDir, 'epoxy.wasm'))

  const alpineCache = await ensureStockAlpineErofs(PROJECT_ROOT, unkernelVersion)
  const fsdCached = ensureGuestFsdBinary(PROJECT_ROOT)

  const layered = await ensureLayeredAlpineErofs({
    projectRoot: PROJECT_ROOT,
    kernelWasmPath,
    stockAlpinePath: alpineCache,
    fsdBinaryPath: fsdCached,
  })

  const coreDigest = createHash('sha256').update(readFileSync(layered.core.erofsPath)).digest('hex').slice(0, 12)
  const coreFileName = `alpine-core.${coreDigest}.erofs`
  copyFileSync(layered.core.erofsPath, join(vmDir, coreFileName))
  const { fsck } = await ensureHostErofsTools(PROJECT_ROOT, process.env.ZIG ?? 'zig')
  const python = packPython(fsck, layered.core.erofsPath, layered.pythonExtra.erofsPath, distrosDir)

  const ffmpegCoreJsSrc = fileURLToPath(import.meta.resolve('@ffmpeg/core'))
  const ffmpegWasmSrc = fileURLToPath(import.meta.resolve('@ffmpeg/core/wasm'))
  const ffmpegJsHash = createHash('sha256').update(readFileSync(ffmpegCoreJsSrc)).digest('hex').slice(0, 12)
  const ffmpegWasmHash = createHash('sha256').update(readFileSync(ffmpegWasmSrc)).digest('hex').slice(0, 12)
  const ffmpegRelJs = `wasm/ffmpeg/ffmpeg-core.${ffmpegJsHash}.js`
  const ffmpegRelWasm = `wasm/ffmpeg/ffmpeg-core.${ffmpegWasmHash}.wasm`
  mkdirSync(join(distrosDir, 'wasm/ffmpeg'), { recursive: true })
  copyFileSync(ffmpegCoreJsSrc, join(distrosDir, ffmpegRelJs))
  copyFileSync(ffmpegWasmSrc, join(distrosDir, ffmpegRelWasm))

  const engineArchive = join(PROJECT_ROOT, 'prebuilds/libreoffice-wasm.tar.gz')
  const { ensureOfficeFonts } = await import('./stage-office-fonts.ts')
  const fontFaces = await ensureOfficeFonts()
  const fontRoot = join(PROJECT_ROOT, 'node_modules/.cache/dsh-vm/libreoffice-wasm')
  const loHash = createHash('sha256').update(readFileSync(engineArchive))
  for (const { file } of fontFaces) loHash.update(file).update(readFileSync(join(fontRoot, file)))
  const loRelDir = `wasm/libreoffice.${loHash.digest('hex').slice(0, 12)}`
  const loDest = join(distrosDir, loRelDir)
  mkdirSync(join(loDest, 'fonts'), { recursive: true })
  execFileSync('tar', ['-xzf', engineArchive, '-C', loDest])
  for (const { file } of fontFaces) copyFileSync(join(fontRoot, file), join(loDest, file))
  const libreofficeEntry = { base: `${loRelDir}/` }

  writeFileSync(
    join(vmDir, 'distro-manifest.json'),
    `${JSON.stringify({
      kernel: `../vm/${kernelName}`,
      kernelBytes: upKernel.byteLength,
      coreBytes: layered.core.sizeBytes,
      core: `../vm/${coreFileName}`,
      python,
      ffmpeg: { coreJs: ffmpegRelJs, wasm: ffmpegRelWasm },
      libreoffice: libreofficeEntry,
      ...(process.env.DSH_DISTROS_BASE ? { distrosBase: process.env.DSH_DISTROS_BASE } : {}),
    }, null, 2)}\n`,
  )

  const fsdSize = readFileSync(fsdCached).byteLength
  console.log(
    `      linux vm assets: unkernel.wasm UP (${(upKernel.byteLength / 1048576).toFixed(2)} MB, stripped from ${(rawByteLength / 1048576).toFixed(2)} MB) → dist/vm/\n`
    + `      core layer:   ${coreFileName} (${(layered.core.sizeBytes / 1048576).toFixed(2)} MB, dsh-fsd ${(fsdSize / 1024).toFixed(1)} KiB, cached=${String(layered.core.cached)}) → dist/vm/ (Static Assets + SW Cache)\n`
    + `      on-demand Python packages: ${Object.entries(python.packs).map(([name, pack]) => name + " " + (pack.bytes / 1e6).toFixed(1) + " MB").join(", ")} → dist/distros/python/ (R2)\n`
    + `      ffmpeg wasm:  ${ffmpegRelWasm} (${(readFileSync(ffmpegWasmSrc).byteLength / 1048576).toFixed(2)} MB) → dist/distros/ (R2)`
    + `\n      office wasm:  ${libreofficeEntry.base} (single-threaded soffice.wasm) → dist/distros/ (R2)`,
  )
  return upKernel.byteLength + layered.core.sizeBytes
}

const linuxBytes = await packLinuxVmAssets(pkg.dependencies.unkernel)

// 4. Emit PWA index.html, manifest.webmanifest, _headers, open-in-app/apps & Workbox sw.js
console.log('[3/3] Emitting index.html, manifest.webmanifest, _headers, and Workbox sw.js...')
const outAssetDir = join(DIST_DIR, 'dsh-browser')
const buildDigest = createHash('sha256')
  .update(readFileSync(imageOut))
  .update(readFileSync(join(DIST_DIR, 'vm/distro-manifest.json')))
  .update(readFileSync(join(outAssetDir, 'worker.js')))
  .update(readFileSync(join(outAssetDir, 'ffmpeg-worker.js')))
  .update(readFileSync(join(outAssetDir, 'office-worker.js')))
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
  .replace('IMAGE_URL', `./vfs/${imageName}`)
  .replace('STARTUP_BYTES', String(packResult.image.byteLength + linuxBytes))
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
  Cache-Control: public, max-age=31536000, immutable
  Content-Type: application/gzip

/vm/unkernel.*.wasm
  Cache-Control: public, max-age=31536000, immutable
  Content-Type: application/wasm

/vm/*.erofs
  Accept-Ranges: bytes
  Cache-Control: public, max-age=31536000, immutable
  Content-Type: application/octet-stream

/distros/*
  Accept-Ranges: bytes
  Cache-Control: public, max-age=31536000, immutable

/open-in-app/apps
  Content-Type: application/json; charset=utf-8
`)

// Exclude large `.erofs` images (> 25 MiB Workers Assets limit) from `[assets]`; R2 serves `/distros/*` in prod.
writeFileSync(join(DIST_DIR, '.assetsignore'), 'distros/\n')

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
    { url: versioned('./dsh-browser/bootstrap.js'), revision: null },
    { url: versioned('./dsh-browser/worker.js'), revision: null },
    { url: `./vfs/${imageName}`, revision: null },
    { url: './vm/distro-manifest.json', revision: buildDigest },
  ],
  maximumFileSizeToCacheInBytes: 32 * 1024 * 1024,
})
for (const w of warnings) console.warn('[workbox]', w)
console.log(`      workbox precache: ${String(count)} entries (${(size / 1048576).toFixed(2)} MB)`)
console.log(`\nBuild complete (${buildDigest}) → ${DIST_DIR}`)
