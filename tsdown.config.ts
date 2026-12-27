import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type UserConfig } from 'tsdown'

const PROJECT_ROOT = dirname(fileURLToPath(import.meta.url))
const DSH_REPO = resolve(process.env.DSH_REPO_ROOT ?? join(PROJECT_ROOT, 'vendor/deepseek-harness'))
const RUNTIME_DIR = join(DSH_REPO, 'packages/experimental/webworker-runtime')
const requireFromRuntime = createRequire(join(RUNTIME_DIR, 'package.json'))
const { MODULE_PROXIES, MODULE_PROXY_PREFIXES } = await import(join(RUNTIME_DIR, 'src/module-proxies.ts')) as {
  MODULE_PROXIES: Record<string, string>
  MODULE_PROXY_PREFIXES: Record<string, string>
}

const runtimeSrc = (rel: string): string => join(RUNTIME_DIR, 'src', rel.replace(/^\.\//, ''))
const SHELL_PARSER_ENTRY = join(dirname(requireFromRuntime.resolve('@yarnpkg/parsers/package.json')), 'lib/shell.js')
const BUFFER_ENTRY = requireFromRuntime.resolve('buffer/')

const runtimeAliasPlugin = {
  name: 'dsh-runtime-alias',
  resolveId(source: string): string | null {
    return source.startsWith('#dsh-runtime/') ? runtimeSrc(source.slice('#dsh-runtime/'.length)) : null
  },
}

const unkernelAliasPlugin = {
  name: 'dsh-unkernel-alias',
  resolveId(source: string): string | null {
    return source.startsWith('#unkernel/')
      ? join(PROJECT_ROOT, 'vendor/unkernel/js', source.slice('#unkernel/'.length))
      : null
  },
}

const easytierAliasPlugin = {
  name: 'dsh-easytier-alias',
  resolveId(source: string): string | null {
    return source.startsWith('#easytier-runtime/')
      ? join(PROJECT_ROOT, 'vendor/easytier/easytier-js/runtime/src', source.slice('#easytier-runtime/'.length))
      : null
  },
}

const DATA_JS_PREFIX = 'data:text/javascript;base64,'
const dataUrlJsPlugin = {
  name: 'dsh-data-url-js',
  resolveId(source: string): string | null {
    return source.startsWith(DATA_JS_PREFIX) ? `\0data-js:${source.slice(DATA_JS_PREFIX.length)}` : null
  },
  load(id: string): string | null {
    return id.startsWith('\0data-js:') ? Buffer.from(id.slice('\0data-js:'.length), 'base64').toString('utf8') : null
  },
}

const workerPlugins = [
  runtimeAliasPlugin,
  unkernelAliasPlugin,
  dataUrlJsPlugin,
  {
    name: 'dsh-module-proxies',
    resolveId(source: string): string | null {
      const exact = MODULE_PROXIES[source]
      if (exact !== undefined) return runtimeSrc(exact)
      for (const [prefix, replacement] of Object.entries(MODULE_PROXY_PREFIXES)) {
        if (source.startsWith(prefix)) return runtimeSrc(replacement)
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

const ios = process.env.DSH_IOS === '1'
const dist = ios ? 'ios/dist' : 'dist'
const browserDir = join(dist, 'dsh-browser')
const RELAY = ios ? '/_relay' : (process.env.DSH_RELAY ?? '/_relay').replace(/\/+$/, '')
const DISTROS_ORIGIN = /^https?:\/\//i.test(process.env.DSH_DISTROS_BASE ?? '')
  ? new URL(process.env.DSH_DISTROS_BASE!).origin
  : ''
const define = {
  __DSH_IOS__: JSON.stringify(ios),
  __DSH_RELAY__: JSON.stringify(RELAY),
}
const pluginExternal = [/^react(?:\/|$)/, /^react-dom(?:\/|$)/, /^@deepseek-ai\//]

export default defineConfig([
  // 1. Dedicated Host Worker (Cordis host + OPFS metadata mirror + unkernel Linux VM)
  {
    entry: { worker: 'src/worker/main.ts' },
    outDir: browserDir,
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
  },
  // Edge.js owns its WASIX workers and mounts only the directories granted by the Host.
  {
    entry: { 'edge-worker': 'src/worker/modules/edge/worker.ts' },
    define,
    plugins: [unkernelAliasPlugin],
    outDir: browserDir,
    format: ['esm'],
    platform: 'browser',
    target: 'es2022',
    minify: true,
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: { alwaysBundle: [/.*/], onlyBundle: false },
  },
  // 1a. Dedicated unkernel Linux VM Worker (zero-patch tailscale-port NetBackend extension)
  {
    entry: { 'unkernel-worker': 'src/worker/vm/unkernel-worker.ts' },
    outDir: browserDir,
    format: ['esm'],
    platform: 'browser',
    target: 'es2022',
    minify: true,
    sourcemap: false,
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: { alwaysBundle: [/.*/], neverBundle: [/^node:/], onlyBundle: false },
    plugins: [unkernelAliasPlugin],
    outputOptions: { codeSplitting: false },
  },
  // 1b. Ephemeral FFmpeg WASM sub-Worker (spawned lazily on first `ffmpeg` / `ffprobe` call)
  {
    entry: { 'ffmpeg-worker': 'src/worker/modules/ffmpeg/worker.ts' },
    define,
    outDir: browserDir,
    format: ['esm'],
    platform: 'browser',
    target: 'es2022',
    minify: true,
    sourcemap: false,
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: { alwaysBundle: [/.*/], neverBundle: [/^node:/], onlyBundle: false },
    outputOptions: { codeSplitting: false },
  },
  // 1c. Ephemeral Office WASM / reamkit sub-Worker (spawned lazily on first `dsoffice` / `soffice` / `ctx.officeKit` call)
  {
    entry: {
      'office-worker': 'src/worker/modules/office/worker.ts',
      'office-ream': 'src/worker/modules/office/ream.ts',
    },
    define,
    outDir: browserDir,
    format: ['esm'],
    platform: 'browser',
    target: 'es2022',
    minify: true,
    sourcemap: false,
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: { alwaysBundle: [/.*/], neverBundle: [/^node:/], onlyBundle: false },
  },
  // 1d. Ephemeral ONNX Runtime Web sub-Worker (spawned lazily on first `onnx-run` / Python `onnxruntime` call)
  {
    entry: { 'onnx-worker': 'src/worker/modules/onnx/worker.ts' },
    outDir: browserDir,
    format: ['esm'],
    platform: 'browser',
    target: 'es2022',
    minify: true,
    sourcemap: false,
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: { alwaysBundle: [/.*/], neverBundle: [/^node:/], onlyBundle: false },
    outputOptions: { codeSplitting: false },
  },
  // 1e. Dedicated Tailscale WASM Worker (single shared Tailscale node for fetch & VM overlay)
  {
    entry: { 'tailscale-worker': 'src/worker/tailscale/worker.ts' },
    outDir: browserDir,
    format: ['esm'],
    platform: 'browser',
    target: 'es2022',
    minify: true,
    sourcemap: false,
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: { alwaysBundle: [/.*/], neverBundle: [/^node:/], onlyBundle: false },
    outputOptions: { codeSplitting: false },
  },
  // 1e2. Dedicated EasyTier WASI WASM Worker (single shared EasyTier mesh node for VM overlay/egress)
  {
    entry: { 'easytier-worker': 'src/worker/easytier/worker.ts' },
    outDir: browserDir,
    format: ['esm'],
    platform: 'browser',
    target: 'es2022',
    minify: true,
    sourcemap: false,
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: { alwaysBundle: [/.*/], neverBundle: [/^node:/], onlyBundle: false },
    plugins: [easytierAliasPlugin],
    outputOptions: { codeSplitting: false },
  },
  // 1f. Dedicated Remote SSH WASM Worker (transport-neutral SSH + pinned loopback HTTP/WS)
  {
    entry: { 'remote-worker': 'src/worker/remote/worker.ts' },
    outDir: browserDir,
    format: ['esm'],
    platform: 'browser',
    target: 'es2022',
    minify: true,
    sourcemap: false,
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: { alwaysBundle: [/.*/], neverBundle: [/^node:/], onlyBundle: false },
    plugins: [unkernelAliasPlugin],
    define,
    outputOptions: { codeSplitting: false },
  },
  // 2. Pre-Cordis page bootstrap
  {
    entry: { bootstrap: 'src/page/bootstrap.ts' },
    outDir: browserDir,
    format: ['esm'],
    platform: 'browser',
    target: 'es2022',
    minify: true,
    sourcemap: false,
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: { alwaysBundle: [/.*/], onlyBundle: false },
    plugins: [runtimeAliasPlugin, unkernelAliasPlugin],
    define,
    outputOptions: { codeSplitting: false },
  },
  // 3. Service Worker template (Workbox injects `self.__WB_MANIFEST` in scripts/pack-dist.ts)
  {
    entry: { sw: 'src/sw/sw.ts' },
    outDir: dist,
    format: ['iife'],
    platform: 'browser',
    target: 'es2022',
    minify: false,
    sourcemap: false,
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: { alwaysBundle: [/.*/], onlyBundle: false },
    define: { __DSH_DISTROS_ORIGIN__: JSON.stringify(DISTROS_ORIGIN) },
    outputOptions: { codeSplitting: false, entryFileNames: 'sw.js' },
  },
  // 4. Native UI plugin client face (wrapped into upstream `__ModuleLoader__.load`)
  ...['browser-workspace', 'easytier', 'tailscale', 'local-mounts'].map((plugin): UserConfig => ({
    entry: { client: `plugins/${plugin}/src/client.tsx` },
    outDir: `plugins/${plugin}/lib`,
    format: ['cjs'],
    platform: 'browser',
    target: 'es2022',
    minify: true,
    sourcemap: false,
    fixedExtension: false,
    dts: false,
    clean: false,
    define,
    deps: { neverBundle: pluginExternal, alwaysBundle: ['qr/dom.js'] },
    outputOptions: { codeSplitting: false },
    onSuccess() {
      const dir = join(PROJECT_ROOT, 'plugins', plugin)
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name: string }
      const cjsPath = join(dir, 'lib/client.cjs')
      const clientCjs = readFileSync(cjsPath, 'utf8').replace(/\n?\/\/# sourceMappingURL=.*$/, '')
      const license = plugin === 'browser-workspace'
        ? `/*! qr\n${readFileSync(join(PROJECT_ROOT, 'node_modules/qr/LICENSE-MIT'), 'utf8')}*/\n` : ''
      rmSync(cjsPath)
      writeFileSync(
        join(dir, 'lib/client.js'),
        `${license}window.__ModuleLoader__.load({id:${JSON.stringify(manifest.name)},factory:require=>{var module={exports:{}};var exports=module.exports;${clientCjs}\nreturn module.exports}});\n`,
      )
    },
  })),
  // 5. Native UI plugin host entry
  {
    entry: { index: 'plugins/browser-workspace/src/index.ts' },
    deps: { neverBundle: [/^@deepseek-ai\//, '@dsh-browser/ssh-tool'] },
    outDir: 'plugins/browser-workspace/lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2022',
    sourcemap: false,
    fixedExtension: false,
    dts: false,
    clean: false,
  },
  // 6. Linux VM Cordis runtime plugin (ctx.fs, ctx.subprocess, ctx.sandbox)
  {
    entry: { index: 'plugins/linux-runtime/src/index.ts' },
    outDir: 'plugins/linux-runtime/lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2022',
    sourcemap: false,
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: { neverBundle: [/^@deepseek-ai\//, /^node:/, '@dsh-browser/vm-bridge', '@dsh-browser/ssh-tool', /^unkernel(?:\/|$)/] },
    outputOptions: { codeSplitting: false },
  },
])
