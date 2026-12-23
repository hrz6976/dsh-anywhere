/**
 * Post-bundle assembly for dsh-browser (`dist/`):
 * 1. Copies upstream `apps/web/dist` shell assets (minus preview pages and source maps).
 * 2. Packs `dist/vfs-image.<hash>.tar.gz` + `dist/lazy/*.tar.gz` via upstream `webworker-packer`,
 *    including `@dsh-browser/browser-workspace` and optional/connector bundles.
 * 3. Splices the versioned bootstrap script into `dist/index.html`, updates `manifest.webmanifest`,
 *    emits `dist/open-in-app/apps` and Cloudflare Workers `dist/_headers`.
 * 4. Injects the hashed precache manifest into `dist/sw.js` via `workbox-build`.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { linkSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { buildSync } from 'esbuild'
import { readTarGzArchive } from '../src/worker/vm/tar-gz.ts'
import type { DistroManifest, RuntimeFonts } from '../src/shared/protocol.ts'
import { guestPrebuilds, objectKey } from './guest-prebuilds.ts'
import { CONNECTOR_COMMANDS, ensureConnectorsPrebuild } from './pack-connectors.ts'
import { chromiumCommands } from '../src/worker/modules/chromium/index.ts'
import { chromiumArchive } from './chromium/archive.ts'
import { injectManifest } from 'workbox-build'

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_REPO = resolve(process.env.DSH_REPO_ROOT ?? join(PROJECT_ROOT, 'vendor/deepseek-harness'))
const ios = process.env.DSH_IOS === '1'
const DIST_DIR = join(PROJECT_ROOT, ios ? 'ios/dist' : 'dist')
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
  config: { unpackablePackages: string[] }
}
const UNPACKABLE_PACKAGES = new Set(pkg.config.unpackablePackages)
const browserPlugins = new Map([
  ['@dsh-browser/local-mounts', join(PROJECT_ROOT, 'plugins/local-mounts')],
  ['@dsh-browser/tailscale', join(PROJECT_ROOT, 'plugins/tailscale')],
  ['@dsh-browser/easytier', join(PROJECT_ROOT, 'plugins/easytier')],
])
const PACKED_OPTIONAL_BUNDLES: readonly string[] = [...OPTIONAL_BUNDLES, ...CONNECTOR_BUNDLES]
  .filter((bundle: string) => !UNPACKABLE_PACKAGES.has(bundle))

const BROWSER_PLATFORM_CONFIG: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'session-persistence-jsonl': { compression: 'none' },
  'ptc-runtime': { launch: { kind: 'node-script', executable: '/opt/dsh/bin/edge-ptc', bootstrapPath: '/workspace/ptc.mjs' } },
  'sandbox-policy': { workspaceRoot: '/workspaces/default', additionalWritableRoots: ['/mnt'] },
  'fs-sandbox': { cwd: '/workspaces/default' },
  'office-kit': { outputDirectory: '/root/.dsh/cache/office-kit' },
  'spill-local': { root: '/root/.dsh/cache/spills' },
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
  const dir = browserPlugins.get(bundle) ?? resolveBundleDir('dsh-browser-build', bundle, manifest, cliDir)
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
const platformPatch = [
  ...Object.entries(BROWSER_PLATFORM_CONFIG).flatMap(([id, fields]) => {
    const row = findRow(composedBase, id)
    if (row === undefined) return []
    const config = typeof row.config === 'object' && row.config !== null && !Array.isArray(row.config) ? row.config : {}
    return [{ id, config: { ...config, ...fields } }]
  }),
  { id: 'subprocess', disabled: true },
  { id: 'remote-connection', disabled: true }, // Server pairing is unavailable in the browser.
  { id: 'sandbox', disabled: true },
  { id: 'feishu', config: { binDir: '/root/.dsh/bin' } },
  { id: 'wecom', config: { binDir: '/root/.dsh/bin' } },
  {
    insert: [
      { id: 'dsh-browser-linux-runtime', name: linuxRuntimeManifest.name },
      { id: 'dsh-browser-workspace', name: pluginManifest.name },
    ],
  },
]
const workspaces = indexWorkspacePackages(DSH_REPO) as Map<string, string>
for (const [name, dir] of browserPlugins) workspaces.set(name, dir)
workspaces.set(pluginManifest.name, PLUGIN_DIR)
workspaces.set(linuxRuntimeManifest.name, LINUX_RUNTIME_DIR)

function resolveWorkspaceVersion(dep: string, spec: string, workspaces: ReadonlyMap<string, string>): string {
  if (!spec.startsWith('workspace:')) return spec
  const suffix = spec.slice('workspace:'.length)
  if (suffix !== '*' && suffix !== '~' && suffix !== '^') return suffix
  const dir = workspaces.get(dep)
  if (dir === undefined) throw new Error(`Missing workspace package ${dep} for installation dependency ${spec}`)
  const version = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version?: string }).version
  if (version === undefined) throw new Error(`Workspace package ${dep} at ${dir} declares no version`)
  return suffix === '*' ? version : `${suffix}${version}`
}

const baseInstallation = installationManifest(DSH_REPO)
const installationPkg = JSON.parse(readFileSync(baseInstallation.manifest, 'utf8')) as {
  dependencies?: Record<string, string>
}
const filteredDeps: Record<string, string> = {}
for (const [dep, ver] of Object.entries(installationPkg.dependencies ?? {})) {
  if (!UNPACKABLE_PACKAGES.has(dep)) filteredDeps[dep] = resolveWorkspaceVersion(dep, ver, workspaces)
}
for (const bundle of [...CONNECTOR_BUNDLES, ...browserPlugins.keys()]) {
  if (UNPACKABLE_PACKAGES.has(bundle)) continue
  const dir = workspaces.get(bundle)
  if (dir === undefined) continue
  const version = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version?: string }).version
  if (version !== undefined) filteredDeps[bundle] = version
}
const tempManifestDir = mkdtempSync(join(tmpdir(), 'dsh-browser-install-'))
const tempManifestPath = join(tempManifestDir, 'package.json')
writeFileSync(
  tempManifestPath,
  JSON.stringify({ ...installationPkg, dependencies: filteredDeps }, null, 2) + '\n',
)

const pageAssets: { url: string; revision: null }[] = []
let packResult: ReturnType<typeof packVfsImage>
try {
  packResult = packVfsImage({
    root: '/opt/dsh',
    profile: 'web',
    // Web patches also name native Computer Use providers disabled on the Linux worker.
    roster: [...rosterSet].filter(name => !UNPACKABLE_PACKAGES.has(name)),
    emitPageAsset(packageName: string, assetPath: string, bytes: Uint8Array) {
      const target = join(DIST_DIR, 'plugins', packageName, 'assets', assetPath)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, bytes)
      pageAssets.push({ url: packageAssetReference(packageName, assetPath), revision: null })
    },
    installation: { name: baseInstallation.name, manifest: tempManifestPath },
    workspaces,
    resolveFrom: DSH_REPO,
    configTrees: configTrees(DSH_REPO),
    platformPatch,
    entries: [...IMAGE_ENTRY_SEEDS, '@xterm/headless', '@xterm/addon-serialize'],
  })
} finally {
  rmSync(tempManifestDir, { recursive: true, force: true })
}
if (packResult.missing.length > 0) {
  throw new Error(`VFS pack left ${String(packResult.missing.length)} unresolved dependencies:\n${packResult.missing.join('\n')}`)
}

const r2Keys: string[] = []
const imageName = `vfs-image.${createHash('sha256').update(packResult.image).digest('hex').slice(0, 16)}.tar.gz`
const imageOut = join(DIST_DIR, imageName)
writeFileSync(imageOut, packResult.image)
r2Keys.push(imageName)
for (const archive of packResult.lazyArchives) {
  const archivePath = join(DIST_DIR, archive.name)
  mkdirSync(dirname(archivePath), { recursive: true })
  writeFileSync(archivePath, archive.image)
  r2Keys.push(archive.name)
}
process.stdout.write(describePack(packResult, DSH_REPO, imageOut).join('\n'))

// 3. Emit stripped UP unkernel.wasm, R2 objects, and the VM manifest
async function packLinuxVmAssets() {
  const { buildUpKernelWasm } = await import('./build-alpine-erofs.ts')

  const vmDir = join(DIST_DIR, 'vm')
  mkdirSync(vmDir, { recursive: true })

  const { upKernel, rawByteLength } = await buildUpKernelWasm(PROJECT_ROOT)
  const kernelName = `unkernel.${createHash('sha256').update(upKernel).digest('hex').slice(0, 12)}.wasm`
  const kernelWasmPath = join(vmDir, kernelName)
  writeFileSync(kernelWasmPath, upKernel)

  const epoxyJsSrc = fileURLToPath(import.meta.resolve('@mercuryworkshop/epoxy-tls/minimal-epoxy'))
  const epoxyWasmSrc = join(dirname(epoxyJsSrc), 'epoxy.wasm')
  copyFileSync(epoxyWasmSrc, join(vmDir, 'epoxy.wasm'))

  // Hard links give the local preview and CI artifact the same URLs as R2 without
  // unpacking or copying the payloads. Wrangler excludes exactly these keys.
  function publish(file: string, name: string, digest: string) {
    const key = objectKey(name, digest)
    linkSync(file, join(DIST_DIR, key))
    r2Keys.push(key)
    return key
  }
  const { digests } = await guestPrebuilds(upKernel, false)
  const keys = Object.fromEntries(Object.entries(digests)
    .filter(([name]) => name !== 'index.json' && name !== 'libreoffice.tar.gz')
    .map(([name, digest]) => [name, publish(join(PROJECT_ROOT, 'prebuilds', name), name, digest)]))

  // Keep Wasmer's relative import graph intact, including its nested Worker and WASM URLs.
  const sdk = join(PROJECT_ROOT, 'node_modules/@wasmer/sdk')
  const edgeDir = join(DIST_DIR, 'dsh-browser')
  for (const name of ['dist', 'pkg', 'LICENSE']) {
    cpSync(join(sdk, name), join(edgeDir, 'wasmer', name), {
      recursive: true, filter: path => !path.endsWith('.map') && !path.endsWith('.d.ts'),
    })
  }
  // WebKit can bypass the service worker for imports in nested workers.
  // Bind the SDK URL supplied by Wasmer to the same bundled SDK at build time.
  const worker = readFileSync(join(sdk, 'dist/browser-worker.js'), 'utf8')
  const sdkImport = 'import(/* @vite-ignore */ data.sdkUrl)'
  if (!worker.includes(sdkImport)) throw Error('Wasmer browser worker SDK import changed')
  buildSync({
    stdin: {
      contents: worker.replace(sdkImport, 'import("../pkg/wasmer_sdk_js.js")'),
      resolveDir: join(sdk, 'dist'),
    },
    outfile: join(edgeDir, 'wasmer/dist/browser-worker.js'),
    bundle: true, format: 'esm',
  })
  // The VFS packer lowers ESM for the Host. Edge.js needs the unmodified Node bootstrap.
  copyFileSync(join(DSH_REPO, 'packages/ptc-runtime/ptc-runtime-node/lib/process.js'), join(edgeDir, 'ptc.mjs'))
  const edgeFile = join(PROJECT_ROOT, 'prebuilds/edge.webc.gz')
  const edge = publish(edgeFile, 'edge.webc.gz', createHash('sha256').update(readFileSync(edgeFile)).digest('hex'))

  const connectorsPath = await ensureConnectorsPrebuild(PROJECT_ROOT, DSH_REPO)
  const connectorsBytes = readFileSync(connectorsPath)
  const connectorsDigest = createHash('sha256').update(connectorsBytes).digest('hex')
  const connectorsKey = publish(connectorsPath, 'connectors.tar.gz', connectorsDigest)

  const chromiumBytes = chromiumArchive()
  const chromiumDigest = createHash('sha256').update(chromiumBytes).digest('hex')
  const chromiumKey = objectKey('chromium.tar.gz', chromiumDigest)
  writeFileSync(join(DIST_DIR, chromiumKey), chromiumBytes)
  r2Keys.push(chromiumKey)

  const baseIndex = JSON.parse(readFileSync(join(PROJECT_ROOT, 'prebuilds', 'index.json'), 'utf8')) as Record<string, unknown>
  const mergedIndexBytes = Buffer.from(JSON.stringify({
    ...baseIndex,
    chromium: {
      commands: chromiumCommands,
      links: ['usr/share/icu'],
      url: chromiumKey,
      bytes: chromiumBytes.byteLength,
      sha256: chromiumDigest,
    },
    connectors: {
      commands: [...CONNECTOR_COMMANDS],
      links: [],
      url: connectorsKey,
      bytes: connectorsBytes.byteLength,
      sha256: connectorsDigest,
    },
  }) + '\n')
  const mergedIndexDigest = createHash('sha256').update(mergedIndexBytes).digest('hex')
  const mergedIndexKey = objectKey('index.json', mergedIndexDigest)
  writeFileSync(join(DIST_DIR, mergedIndexKey), mergedIndexBytes)
  r2Keys.push(mergedIndexKey)
  keys['index.json'] = mergedIndexKey
  const coreFileName = keys['alpine-core.erofs']
  const coreBytes = statSync(join(DIST_DIR, coreFileName)).size
  function packageAsset(specifier: string, name: string) {
    const file = fileURLToPath(import.meta.resolve(specifier))
    return publish(file, name, createHash('sha256').update(readFileSync(file)).digest('hex'))
  }
  const ffmpeg = {
    coreJs: packageAsset('@ffmpeg/core', 'ffmpeg-core.js'),
    wasm: packageAsset('@ffmpeg/core/wasm', 'ffmpeg-core.wasm'),
  }
  function onnxAsset(variant: string) {
    const name = `ort-wasm-simd-threaded.${variant}.wasm`
    const wasm = packageAsset(`onnxruntime-web/${name}`, name)
    return { wasm, bytes: statSync(join(DIST_DIR, wasm)).size }
  }
  const tsWasmPath = join(PROJECT_ROOT, 'prebuilds', 'tailscale.wasm.gz')
  const etWasmPath = join(PROJECT_ROOT, 'prebuilds', 'easytier.wasm.gz')
  const sshWasmPath = join(PROJECT_ROOT, 'prebuilds', 'ssh.wasm.gz')
  if (!existsSync(tsWasmPath)) {
    throw new Error(`Missing ${tsWasmPath}. Run \`npm run prebuilds:tailscale\` first.`)
  }
  if (!existsSync(etWasmPath)) {
    throw new Error(`Missing ${etWasmPath}. Run \`npm run prebuilds:easytier\` first.`)
  }
  if (!existsSync(sshWasmPath)) {
    throw new Error(`Missing ${sshWasmPath}. Run \`npm run prebuilds:ssh\` first.`)
  }
  const tsWasmBytes = readFileSync(tsWasmPath)
  const tailscale = {
    wasm: publish(tsWasmPath, 'tailscale.wasm.gz', createHash('sha256').update(tsWasmBytes).digest('hex')),
    wasmBytes: tsWasmBytes.byteLength,
  }
  const etWasmBytes = readFileSync(etWasmPath)
  const easytier = {
    wasm: publish(etWasmPath, 'easytier.wasm.gz', createHash('sha256').update(etWasmBytes).digest('hex')),
    wasmBytes: etWasmBytes.byteLength,
  }
  const sshWasmBytes = readFileSync(sshWasmPath)
  const ssh = {
    wasm: publish(sshWasmPath, 'ssh.wasm.gz', createHash('sha256').update(sshWasmBytes).digest('hex')),
    wasmBytes: sshWasmBytes.byteLength,
  }

  function publishBytes(name: string, bytes: Uint8Array) {
    const key = objectKey(name, createHash('sha256').update(bytes).digest('hex'))
    writeFileSync(join(DIST_DIR, key), bytes)
    r2Keys.push(key)
    return key
  }

  // Split the pinned upstream tarball at build time. The browser compiles
  // the Wasm stream before opening the Emscripten data package.
  const archive = await readTarGzArchive(pathToFileURL(join(PROJECT_ROOT, 'prebuilds/libreoffice.tar.gz')).href)
  if (!archive) throw Error('Could not extract LibreOffice prebuild')
  const { version, status, engine } = JSON.parse(new TextDecoder().decode(archive.get('libreoffice.json'))) as {
    version: string; status: string; engine: Omit<DistroManifest['libreoffice'], 'version'> & {
      kind: string; fontFaces: { file: string; family: string }[]
    }
  }
  if (status !== 'built' || engine.kind !== 'wasm') throw Error('Expected a built LibreOffice Wasm engine')
  const libreoffice: DistroManifest['libreoffice'] = {
    version, programDirectory: engine.programDirectory,
    wasm: publishBytes('libreoffice.wasm.gz', gzipSync(archive.get(engine.wasm)!)),
    data: publishBytes('libreoffice.data.gz', gzipSync(archive.get(engine.data)!)),
    loader: publishBytes('libreoffice.cjs.gz', gzipSync(archive.get(engine.loader)!)),
    metadata: publishBytes('libreoffice.metadata.json', archive.get(engine.metadata)!),
  }
  archive.clear()

  // The Linux guest still installs the intact font package. Host workers can
  // load the small faces together and fetch individual CJK faces separately.
  function publishFont(name: string, bytes: Uint8Array) {
    const compressed = gzipSync(bytes)
    const sha256 = createHash('sha256').update(compressed).digest('hex')
    return { url: publishBytes(name, compressed), sha256 }
  }
  const temp = mkdtempSync(join(tmpdir(), 'dsh-fonts-'))
  let fonts: RuntimeFonts
  try {
    execFileSync('tar', ['-xzf', join(PROJECT_ROOT, 'prebuilds/fonts.tar.gz'), '-C', temp])
    const dir = join(temp, 'usr/share/fonts/dsh')
    const base: string[] = []
    const faces = engine.fontFaces.map(({ file, family }) => {
      const name = file.split('/').at(-1)!
      if (['Noto Sans SC', 'Noto Serif SC', 'LXGW WenKai'].includes(family)) {
        const asset = publishFont(`fonts.${name}.gz`, readFileSync(join(dir, name)))
        return { name, family, asset }
      }
      base.push(name)
      return { name, family }
    })
    const tar = execFileSync('tar', ['--format=ustar', '-cf', '-', '-C', dir, ...base], {
      maxBuffer: 32 * 1024 * 1024, env: { ...process.env, COPYFILE_DISABLE: '1' },
    })
    fonts = { base: publishFont('fonts-base.tar.gz', tar), faces }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }

  function prefetch(...files: string[]) {
    return { files, bytes: files.reduce((sum, file) => sum + statSync(join(DIST_DIR, file)).size, 0) }
  }
  const edgeBinaries = prefetch(edge, 'dsh-browser/wasmer/pkg/wasmer_sdk_js_bg.wasm')
  const bindings = readdirSync(join(edgeDir, 'wasmer/pkg'), { recursive: true, encoding: 'utf8' })
    .filter(file => /\.m?js$/.test(file))
    .map(file => 'dsh-browser/wasmer/pkg/' + file.replaceAll('\\', '/')).sort()
  writeFileSync(
    join(vmDir, 'distro-manifest.json'),
    `${JSON.stringify({
      kernel: `../vm/${kernelName}`,
      kernelBytes: upKernel.byteLength,
      edge,
      edgeBytes: edgeBinaries.bytes,
      coreBytes,
      core: coreFileName,
      index: keys['index.json'],
      ffmpeg,
      libreoffice,
      fonts,
      onnx: { jspi: onnxAsset('jspi'), asyncify: onnxAsset('asyncify') },
      prefetch: {
        edge: prefetch(...edgeBinaries.files, 'dsh-browser/edge-worker.js', 'dsh-browser/ptc.mjs',
          'dsh-browser/wasmer/dist/index.js', 'dsh-browser/wasmer/dist/node-compat.js',
          'dsh-browser/wasmer/dist/browser-worker.js', ...bindings),
        ffmpeg: prefetch(ffmpeg.coreJs, ffmpeg.wasm),
        office: prefetch(libreoffice.wasm, libreoffice.loader, libreoffice.data, libreoffice.metadata),
      },
      tailscale,
      easytier,
      ssh,
      ...(process.env.DSH_DISTROS_BASE ? { distrosBase: process.env.DSH_DISTROS_BASE } : {}),
    }, null, 2)}\n`,
  )

  console.log(
    `      linux vm assets: unkernel.wasm UP (${(upKernel.byteLength / 1048576).toFixed(2)} MB, stripped from ${(rawByteLength / 1048576).toFixed(2)} MB) → dist/vm/\n`
    + `      R2: ${r2Keys.length} immutable objects including ${coreFileName}`,
  )
  return { indexKey: keys['index.json'] }
}

const { indexKey } = await packLinuxVmAssets()

// 4. Emit PWA index.html, manifest.webmanifest, _headers, open-in-app/apps & Workbox sw.js
console.log('[3/3] Emitting index.html, manifest.webmanifest, _headers, and Workbox sw.js...')
const outAssetDir = join(DIST_DIR, 'dsh-browser')
// Only fetched when the SSH terminal is opened.
const terminalAssets = createHash('sha256')
for (const path of ['xterm/lib/xterm.mjs', 'xterm/css/xterm.css', 'addon-fit/lib/addon-fit.mjs']) {
  const file = join(DSH_REPO, 'packages/client/ui-sidebar-terminal/node_modules/@xterm', path)
  copyFileSync(file, join(outAssetDir, path.split('/').at(-1)!))
  terminalAssets.update(readFileSync(file))
}
let html = readFileSync(join(DIST_DIR, 'index.html'), 'utf8')
html = html.replace(/<title>[^<]*<\/title>/, '<title>DSH Anywhere</title>')
html = html.replace(
  '<meta name="viewport" content="width=device-width, initial-scale=1" />',
  '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />\n    <meta name="apple-mobile-web-app-capable" content="yes" />\n    <meta name="apple-mobile-web-app-status-bar-style" content="default" />\n    <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" />\n    <meta name="theme-color" content="#151517" media="(prefers-color-scheme: dark)" />',
)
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
const appShell = readFileSync(join(PROJECT_ROOT, 'src/page/app-shell.html'), 'utf8')
if (ios) {
  const css = readFileSync(join(PROJECT_ROOT, 'ios/App.css'), 'utf8')
  html = html.replace('<html ', '<html data-compact-layout ')
    .replace('</head>', `<style>\n${css}</style>\n  </head>`)
}
html = html.replace('<body>', '<body>' + appShell + bootScreen
  .replace('BRAND_WORDMARK', renderToStaticMarkup(React.createElement(BrandWordmark, { size: 28 })))
  .replace('IMAGE_URL', `./${imageName}`)
  .replace('STARTUP_BYTES', String(packResult.image.byteLength))
  .replace('WHALE_ATLAS', whaleAtlas.url))
const buildDigest = createHash('sha256')
  .update(html)
  .update(readFileSync(join(DIST_DIR, 'sw.js')))
  .update(terminalAssets.digest())
  .update(readFileSync(imageOut))
  .update(readFileSync(join(DIST_DIR, 'vm/distro-manifest.json')))
  .update(readFileSync(join(DIST_DIR, 'vm/epoxy.wasm')))
  .update(readFileSync(join(outAssetDir, 'worker.js')))
  .update(readFileSync(join(outAssetDir, 'edge-worker.js')))
  .update(readFileSync(join(outAssetDir, 'ptc.mjs')))
  .update(readFileSync(join(outAssetDir, 'wasmer/pkg/wasmer_sdk_js_bg.wasm')))
  .update(readFileSync(join(outAssetDir, 'unkernel-worker.js')))
  .update(readFileSync(join(outAssetDir, 'ffmpeg-worker.js')))
  .update(readFileSync(join(outAssetDir, 'office-worker.js')))
  .update(readFileSync(join(outAssetDir, 'office-ream.js')))
  .update(readFileSync(join(outAssetDir, 'onnx-worker.js')))
  .update(readFileSync(join(outAssetDir, 'tailscale-worker.js')))
  .update(readFileSync(join(outAssetDir, 'easytier-worker.js')))
  .update(readFileSync(join(outAssetDir, 'remote-worker.js')))
  .update(readFileSync(join(outAssetDir, 'bootstrap.js')))
  .digest('hex')
  .slice(0, 12)
const versioned = (path: string): string => `${path}?v=${buildDigest}`

const anchor = html.indexOf('<script type="module"')
if (anchor === -1) throw new Error('index.html missing module script entry tag')
html = `${html.slice(0, anchor)}<script type="module" crossorigin src="${versioned('./dsh-browser/bootstrap.js')}"></script>${html.slice(anchor)}`
writeFileSync(join(DIST_DIR, 'index.html'), html)

const manifestPath = join(DIST_DIR, 'manifest.webmanifest')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
manifest.name = 'DSH Anywhere'
manifest.short_name = 'DSH Anywhere'
manifest.id = './'
manifest.start_url = './'
manifest.scope = './'
manifest.display = 'standalone'
manifest.description = 'Run DeepSeek Harness anywhere — 100% in your browser with offline PWA support, built-in Linux sandbox, and local workspaces.'
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

mkdirSync(join(DIST_DIR, 'open-in-app'), { recursive: true })
writeFileSync(join(DIST_DIR, 'open-in-app/apps'), JSON.stringify({ apps: [] }))

writeFileSync(join(DIST_DIR, '_headers'), `/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp

/
  Cache-Control: no-cache

/index.html
  Cache-Control: no-cache

/sw.js
  Cache-Control: no-cache

/assets/*
  Cache-Control: public, max-age=31536000, immutable

/vm/unkernel.*.wasm
  Cache-Control: public, max-age=31536000, immutable
  Content-Type: application/wasm

/open-in-app/apps
  Content-Type: application/json; charset=utf-8
`)

writeFileSync(join(DIST_DIR, '.assetsignore'), r2Keys.sort().join('\n') + '\n')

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
    { url: `./${imageName}`, revision: null },
    { url: `./${indexKey}`, revision: null },
    { url: versioned('./vm/distro-manifest.json'), revision: null },
  ],
  maximumFileSizeToCacheInBytes: 32 * 1024 * 1024,
})
for (const w of warnings) console.warn('[workbox]', w)
console.log(`      workbox precache: ${String(count)} entries (${(size / 1048576).toFixed(2)} MB)`)
console.log(`\nBuild complete (${buildDigest}) → ${DIST_DIR}`)
