/**
 * Build pipeline for dsh-browser PWA.
 *
 * Produces a 100% static deployment in `dist/` (compatible with GitHub Pages subpath `/dsh/`):
 * 1. Copies upstream `apps/web/dist` shell assets (CSS, JS chunks, fonts, PWA icons, manifest).
 * 2. Bundles `src/worker/main.ts` and `src/page/bootstrap.ts` via tsdown using upstream MODULE_PROXIES.
 * 3. Packs a browser-trimmed `dist/vfs/vfs-image.tar.gz` + `dist/vfs/lazy/*.tar.gz` via
 *    `@deepseek-ai/dsh-experimental-webworker-packer`, setting browser `homePatch`
 *    (`compression: 'none'` + `web.fetchProvider: 'deepseek-fetch-api'`) and NO mock model override.
 * 4. Emits `dist/index.html` with our pre-Cordis bootstrap spliced ahead of upstream's entry tag,
 *    plus `dist/.nojekyll`.
 */
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_REPO = resolve(process.env.DSH_REPO_ROOT ?? join(PROJECT_ROOT, '../deepseek-harness'))
const DIST_DIR = join(PROJECT_ROOT, 'dist')
const WEB_DIST = join(DSH_REPO, 'apps/web/dist')
const RUNTIME_DIR = join(DSH_REPO, 'packages/experimental/webworker-runtime')
const PACKER_DIR = join(DSH_REPO, 'packages/experimental/webworker-packer')

if (!existsSync(WEB_DIST)) {
  throw new Error(`Missing upstream web build at ${WEB_DIST}. Run pnpm run build:artifacts in ${DSH_REPO} first.`)
}

const requireFromRuntime = createRequire(join(RUNTIME_DIR, 'package.json'))
const requireFromRoot = createRequire(join(DSH_REPO, 'package.json'))
// tsdown resolves from the upstream checkout; its types are not visible from this repo.
const { build: tsdownBuild } = requireFromRoot('tsdown') as { build: (options: Record<string, unknown>) => Promise<unknown> }

const {
  MODULE_PROXIES,
  MODULE_PROXY_PREFIXES,
  IMAGE_FILE_NAME,
} = await import(join(RUNTIME_DIR, 'src/index.ts'))

const {
  packVfsImage,
  collectModuleNames,
} = await import(join(PACKER_DIR, 'src/pack.ts'))
const { IMAGE_ENTRY_SEEDS } = await import(join(PACKER_DIR, 'src/rules.ts')) as { IMAGE_ENTRY_SEEDS: readonly string[] }

const {
  configTrees,
  describePack,
  indexWorkspacePackages,
  installationManifest,
} = await import(join(PACKER_DIR, 'src/repository.ts'))

const {
  bundlePatchPaths,
  composeEntries,
  loadOverlayPatches,
  resolveBundleDir,
} = await import(join(DSH_REPO, 'packages/boot/app-boot/lib/index.js'))

const { PROFILE_TEMPLATES, OPTIONAL_BUNDLES, CONNECTOR_BUNDLES } = await import(join(DSH_REPO, 'packages/util/official-bundles/lib/index.js'))

/**
 * Every bundle the plugin manager can offer must be in the image, or installing it fails with
 * `cannot resolve profile bundle … from the dsh installation`. Pack the full optional and
 * connector catalogs (minus native-only ones); page chunks stay in lazy archives.
 */
const UNPACKABLE_BUNDLES = new Set([
  // Ships ~50 MB of native Tencent Meeting binaries that cannot run in a browser.
  '@deepseek-ai/dsh-tencent-meeting',
])
const PACKED_OPTIONAL_BUNDLES: readonly string[] = [...OPTIONAL_BUNDLES, ...CONNECTOR_BUNDLES]
  .filter((bundle: string) => !UNPACKABLE_BUNDLES.has(bundle))

/** Browser-required Loader row overrides written to `home/cordis.patch.yml`. */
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

// ---------------------------------------------------------------------------
// 1. Clean dist & copy upstream web shell assets
// ---------------------------------------------------------------------------
console.log('[1/4] Copying upstream web shell assets...')
rmSync(DIST_DIR, { recursive: true, force: true })
mkdirSync(DIST_DIR, { recursive: true })

for (const entry of readdirSync(WEB_DIST, { withFileTypes: true })) {
  if (entry.name === 'preview' || entry.name === 'preview.html') continue
  cpSync(join(WEB_DIST, entry.name), join(DIST_DIR, entry.name), { recursive: true })
}
removeSourceMaps(DIST_DIR)

// Copy any static public files from dsh-browser/public (e.g., sw.js in Phase 2)
const localPublic = join(PROJECT_ROOT, 'public')
if (existsSync(localPublic)) {
  cpSync(localPublic, DIST_DIR, { recursive: true })
}

// ---------------------------------------------------------------------------
// 2. Bundle custom persistent Host Worker & pre-Cordis bootstrap
// ---------------------------------------------------------------------------
console.log('[2/4] Bundling dsh-browser worker.js and bootstrap.js...')
const runtimeSrc = (rel: string): string => join(RUNTIME_DIR, 'src', rel.replace(/^\.\//, ''))
const SHELL_PARSER_ENTRY = join(dirname(requireFromRuntime.resolve('@yarnpkg/parsers/package.json')), 'lib/shell.js')
const BUFFER_ENTRY = requireFromRuntime.resolve('buffer/')

const workerPlugins = [
  {
    name: 'dsh-module-proxies',
    resolveId(source: string): string | null {
      const exact = MODULE_PROXIES[source]
      if (exact !== undefined) return runtimeSrc(exact)
      for (const [prefix, replacement] of Object.entries(MODULE_PROXY_PREFIXES)) {
        if (source.startsWith(prefix)) return runtimeSrc(replacement as string)
      }
      return null
    },
  },
  {
    name: 'dsh-shell-parser-only',
    resolveId(source: string): string | null {
      return source === '@yarnpkg/parsers' ? SHELL_PARSER_ENTRY : null
    },
  },
  {
    name: 'dsh-buffer-package',
    resolveId(source: string): string | null {
      return source === 'buffer' ? BUFFER_ENTRY : null
    },
  },
]

const outAssetDir = join(DIST_DIR, 'dsh-browser')
// The CORS relay for DeepSeek account sign-in and git (relay/). Empty disables both.
const RELAY = process.env.DSH_RELAY ?? 'https://dsh-cors-relay.1919114.xyz'
const define = { __DSH_RELAY__: JSON.stringify(RELAY.replace(/\/+$/, '')) }
console.log(`      relay: ${RELAY || '(disabled)'}`)
await tsdownBuild({
  entry: { worker: join(PROJECT_ROOT, 'src/worker/main.ts') },
  outDir: outAssetDir,
  format: ['esm'],
  platform: 'browser',
  target: 'es2022',
  minify: true,
  sourcemap: false,
  fixedExtension: false,
  dts: false,
  clean: false,
  deps: { alwaysBundle: [/.*/], onlyBundle: false },
  plugins: workerPlugins,
  define,
  outputOptions: { codeSplitting: false },
})

await tsdownBuild({
  entry: { bootstrap: join(PROJECT_ROOT, 'src/page/bootstrap.ts') },
  define,
  outDir: outAssetDir,
  format: ['esm'],
  platform: 'browser',
  target: 'es2022',
  minify: true,
  sourcemap: false,
  fixedExtension: false,
  dts: false,
  clean: false,
  deps: { alwaysBundle: [/.*/], onlyBundle: false },
  outputOptions: { codeSplitting: false },
})

// ---------------------------------------------------------------------------
// 2b. Build the browser-workspace UI plugin (packed into the image below)
// ---------------------------------------------------------------------------
// Its client face is emitted in the client module system's registration form —
// `__ModuleLoader__.load({ id, factory })` with platform modules (React, Cordis,
// UI primitives) resolved through the injected `require` — so the upstream
// client-modules scanner serves it like any first-party UI plugin.
console.log('[2b] Building plugins/browser-workspace...')
const PLUGIN_DIR = join(PROJECT_ROOT, 'plugins/browser-workspace')
const pluginManifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8')) as { name: string }
const pluginLib = join(PLUGIN_DIR, 'lib')
rmSync(pluginLib, { recursive: true, force: true })
const pluginExternal = [/^react(?:\/|$)/, /^react-dom(?:\/|$)/, /^@deepseek-ai\//]
await tsdownBuild({
  entry: { client: join(PLUGIN_DIR, 'src/client.tsx') },
  outDir: pluginLib,
  format: ['cjs'],
  platform: 'browser',
  target: 'es2022',
  minify: true,
  sourcemap: false,
  fixedExtension: false,
  dts: false,
  clean: false,
  deps: { neverBundle: pluginExternal },
  outputOptions: { codeSplitting: false },
})
await tsdownBuild({
  entry: { index: join(PLUGIN_DIR, 'src/index.ts') },
  outDir: pluginLib,
  format: ['esm'],
  platform: 'node',
  target: 'es2022',
  sourcemap: false,
  fixedExtension: false,
  dts: false,
  clean: false,
})
const clientCjs = readFileSync(join(pluginLib, 'client.cjs'), 'utf8').replace(/\n?\/\/# sourceMappingURL=.*$/, '')
rmSync(join(pluginLib, 'client.cjs'))
writeFileSync(join(pluginLib, 'client.js'), `window.__ModuleLoader__.load({id:${JSON.stringify(pluginManifest.name)},factory:require=>{var module={exports:{}};var exports=module.exports;${clientCjs}\nreturn module.exports}});\n`)

// ---------------------------------------------------------------------------
// 3. Pack browser-trimmed VFS image + lazy chunk archives
// ---------------------------------------------------------------------------
console.log('[3/4] Packing browser-trimmed VFS image...')
const webTemplate = PROFILE_TEMPLATES.web
const bundles = [...new Set([...webTemplate.bundles, ...PACKED_OPTIONAL_BUNDLES])]
const rosterSet = new Set<string>([...bundles, pluginManifest.name])
for (const bundle of bundles) {
  collectModuleNames(readBundlePatches(bundle), rosterSet)
}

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

const packResult = packVfsImage({
  profile: 'web',
  roster: [...rosterSet],
  installation: installationManifest(DSH_REPO),
  workspaces,
  resolveFrom: DSH_REPO,
  configTrees: configTrees(DSH_REPO),
  homePatch,
  // Lazily required (createLazyRequire) by the terminal controller, so the reachability sweep
  // cannot see them from the default seeds; without them every terminal fails to start.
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

// ---------------------------------------------------------------------------
// 4. Emit PWA index.html, manifest.webmanifest, sw.js + GitHub Pages .nojekyll
// ---------------------------------------------------------------------------
console.log('[4/4] Emitting dist/index.html, manifest.webmanifest, sw.js, and .nojekyll...')
// Unhashed entry points carry the build digest as a query, so a new index.html (served
// network-first) never pairs with a cache-first copy of the previous build's bootstrap,
// Worker or VFS image. The bootstrap forwards its own query to the Worker and image URLs.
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
const bootstrapTag = `<script type="module" crossorigin src="${versioned('./dsh-browser/bootstrap.js')}"></script>`
html = `${html.slice(0, anchor)}${bootstrapTag}${html.slice(anchor)}`
writeFileSync(join(DIST_DIR, 'index.html'), html)

// Polish manifest.webmanifest for GitHub Pages subpath & iOS/Android PWA installability
const manifestPath = join(DIST_DIR, 'manifest.webmanifest')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
manifest.id = './'
manifest.start_url = './'
manifest.scope = './'
manifest.display = 'standalone'
manifest.description = 'DeepSeek Harness running 100% in your browser with offline PWA support and persistent OPFS workspace.'
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

// Collect core precache list (app shell + worker + base vfs-image.tar.gz; lazy archives cache on demand)
const precachePaths = new Set<string>([
  './',
  './index.html',
  './manifest.webmanifest',
  './apple-touch-icon.png',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png',
  './favicon.svg',
  './favicon-dark.svg',
  versioned('./dsh-browser/bootstrap.js'),
  versioned('./dsh-browser/worker.js'),
  versioned(`./vfs/${IMAGE_FILE_NAME}`),
])
const collectAssets = (dir: string, relBase: string): void => {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    const rel = `${relBase}/${entry.name}`
    if (entry.isDirectory()) {
      // Skip lazy grammar chunks under assets/langs; they cache on demand
      if (rel === './assets/langs') continue
      collectAssets(full, rel)
    } else {
      precachePaths.add(rel)
    }
  }
}
collectAssets(join(DIST_DIR, 'assets'), './assets')


const swSource = `// Auto-generated PWA Service Worker for dsh-browser (${buildDigest})
const CACHE_NAME = 'dsh-browser-${buildDigest}';
const PRECACHE_URLS = ${JSON.stringify([...precachePaths].sort(), null, 2)};

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Fetch each asset directly so .tar.gz stays raw application/gzip without Content-Encoding.
    await Promise.all(PRECACHE_URLS.map(async (rel) => {
      const url = new URL(rel, self.registration.scope).href;
      try {
        const res = await fetch(url, { cache: 'reload' });
        if (res.ok) await cache.put(url, res);
      } catch {
        // Non-fatal during install; runtime fetch handler will cache on demand.
      }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith('dsh-browser-') && k !== CACHE_NAME).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Never intercept cross-origin requests (e.g., https://api.deepseek.com/*)
  if (url.origin !== self.location.origin) return;
  if (!url.href.startsWith(self.registration.scope)) return;

  // Navigation requests: network-first, falling back to cached index.html for offline cold launch
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const indexUrl = new URL('./index.html', self.registration.scope).href;
      try {
        // Revalidate: GitHub Pages sends max-age=600 for HTML, and a stale index.html would pin
        // the previous build's versioned bootstrap/Worker/image URLs for up to ten minutes.
        const res = await fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' });
        if (res.ok) void cache.put(indexUrl, res.clone());
        return res;
      } catch {
        return (await cache.match(indexUrl)) || new Response('Offline — app shell not cached yet.', { status: 503 });
      }
    })());
    return;
  }

  // Static shell, worker, VFS base image, and lazy archives: cache-first with runtime cache fill
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req.url);
    if (cached) return cached;
    try {
      const res = await fetch(req);
      if (res.ok) {
        void cache.put(req.url, res.clone());
      }
      return res;
    } catch {
      return new Response('Offline', { status: 503, statusText: 'Offline' });
    }
  })());
});
`
writeFileSync(join(DIST_DIR, 'sw.js'), swSource)

// The desktop-only open-in-app probe is a plain page fetch (not tunnelled); answer it statically
// with "no apps" instead of a 404 on every boot.
mkdirSync(join(DIST_DIR, 'open-in-app'), { recursive: true })
writeFileSync(join(DIST_DIR, 'open-in-app/apps'), JSON.stringify({ apps: [] }))
writeFileSync(join(DIST_DIR, '.nojekyll'), '')

console.log(`\nBuild complete (${buildDigest}) → ${DIST_DIR}`)
