# DeepSeek Harness — Browser PWA (`dsh-browser`)

The upstream DeepSeek Harness `web` profile running entirely in the browser: one Dedicated Worker
hosts the unchanged Cordis tree (via upstream `@deepseek-ai/dsh-experimental-webworker-runtime`),
the page runs the stock `dsh web` client, and OPFS keeps the workspace, sessions and settings.

- **Live**: https://dsh.1919114.xyz/
- **Repo**: https://github.com/hrz6976/dsh-browser
- **Upstream pin**: git submodule `vendor/deepseek-harness` (`dsh-v0.2.3-alpha.3` / `841f76d3c`, patched via `patches/deepseek-harness.patch`)

## Layout

```
src/shared/          core-js polyfills, page↔Worker control protocol, build-time RELAY
src/worker/          Worker entry: OPFS mirror, Node-shim fixes, account bridge, workspace ops, pty
src/worker/shell/    the shell: just-bash over the VFS, landlock sandbox fs, child_process routing,
                     custom commands (git, python/pip, pdftotext, zip/unzip/gzip/gunzip)
src/page/            pre-Cordis bootstrap, control client, account bridge, ZIP helpers, sandboxed run_js
src/sw/sw.ts         PWA Service Worker (precache manifest injected by workbox-build)
src/edge/worker.js   Cloudflare Worker serving static `dist/` (`[assets]`) + same-origin `/_relay/*`
plugins/browser-workspace/   UI plugin packed into the image (General → Data rows, Files-panel
                     folder menu upload/download, "Finish DeepSeek sign-in" dialog)
tsdown.config.ts     declarative bundler config (worker, bootstrap, sw, browser-workspace plugin)
wrangler.toml        Cloudflare Workers deployment config (`dsh.1919114.xyz`)
playwright.config.ts Playwright Test config (Chrome + WebKit iPhone 13)
vendor/deepseek-harness/  git submodule pinned to `dsh-v0.2.3-alpha.3` (mapped via `#dsh-runtime/*`)
patches/             minimal patch against upstream deepseek-harness (dsh-v0.2.3-alpha.3)
scripts/             patch:upstream, pack-dist (VFS image + Workbox), local dev server
tests/e2e.spec.ts    Playwright Test E2E suite (Chrome + WebKit/iPhone 13)
```

## Diagnosing startup

In DevTools → Performance, record a reload and inspect the `dsh:` marks under **Timings**.
Each mark starts a phase: runtime bootstrap, storage probe, archive transfer (with streaming
decompression), final unpack/mount, workspace restore, host startup, and interface plugins.
`dsh:mounted` marks the handoff to the application UI. The progress bar counts compressed
archive bytes read from the network or cache; other steps have labels rather than estimated percentages.

Client plugins' published images and fonts live under `plugins/<package>/assets/`, outside the
startup archive. The browser requests them when the UI references them. After UI mount the service
worker precaches the rest for offline use. Host modules remain in the VFS for synchronous imports.

## Linux VM

The harness and the Linux VM share `/workspaces` and `/root/.dsh`. The host Worker stores both volumes in OPFS and mounts them into the VM over 9p. The rest of the guest's `/root` lives on its private ext4 disk. The guest uses `/tmp`, and the host uses the shared, boot-cleared `/root/.dsh/cache/tmp`.

Both shared volumes support symbolic links and hard links. Git, Bash and the terminal run in Debian 13. Use `apt-get` for system packages and Python 3.13 virtual environments for third-party wheels. Python and its native packages install on first use. LibreOffice, FFmpeg, and ONNX Runtime Web (`onnx-run` and Python `import onnxruntime`) run in ephemeral browser Workers (ONNX uses WebGPU when available, otherwise Wasm SIMD) and accept file paths under either shared volume. Composer uploads can be read from the VM at their attachment paths. Debian starts with its own guest root. The two shared volumes retain their contents across the switch.

### Known limitations

- The single-vCPU VM can delay each 9p request by about 20 ms while another guest process uses the CPU. In the spike, Git clone and status on 9p exceeded 45 s beside a CPU-bound job, compared with 357 ms on ext4.
- Shared mounts do not support writable shared mmap. Keep SQLite WAL, LMDB and writable NumPy memory maps on guest ext4.
- The VM can follow symlinks to its private filesystem. Host file tools treat those targets as missing, and ZIP exports omit symlinks.
- Existing browser profiles need a one-time site-data reset for the new layout. Export workspaces you want to keep before clearing site data.

## Browser-specific fixes on top of upstream

| Problem | Fix |
|---|---|
| `Symbol.dispose is not defined` creating sessions on Safari/iOS without explicit resource management | `src/shared/polyfills.ts`, loaded first in page and Worker |
| Composer/drag-and-drop uploads failed (`ATTACHMENT_WRITE_FAILED`): VFS rejected numeric `open()` flags, `fs.constants` lacked `O_EXCL` | `patchNumericOpenFlags` in `src/worker/node-patches.ts` |
| Ripgrep, shell tools and Git require native commands | Debian executes them through unkernel |
| Terminal: `os.userInfo` missing, `node-pty` unimplemented, `@xterm/headless` not packed | `node-patches.ts`, `pty.ts`, extra packer `entries` |
| Account sign-in crashed: `Buffer` lacked `base64url`, `crypto` lacked `timingSafeEqual` | `src/worker/node-patches.ts` |
| Account sign-in: platform.deepseek.com has no CORS; OAuth needs a loopback redirect | relay + loopback callback rewrite + callback replay (`account-bridge.ts`, page and Worker) |
| Installing plugins failed: bundles missing from the image | build packs every optional and connector bundle (except native-only Tencent Meeting) |
| Browser platform settings and user overrides | Installed browser settings and shared user patches use separate Cordis layers |
| Returning visitors kept a stale build | installed shell served from Cache Storage, with SW update checks; content-addressed VFS, Linux kernel and Debian assets |
| Floating "OPFS" pill covered the send button / plugin toggles and sat above dialogs | replaced by the native `browser-workspace` UI plugin |

## Develop

```bash
git submodule update --init
npm run patch:upstream  # apply tracked patches to the pinned submodules
npm run build           # dist/ (needs a built vendor/deepseek-harness, or DSH_REPO_ROOT)
npm run serve           # http://127.0.0.1:4173/ — includes same-origin /_relay + /oauth/callback
npm run dev:edge        # local Cloudflare Workers preview (wrangler dev)
npm run typecheck
npm run test            # Playwright Test (all projects); pass `-- --project=chrome -g signIn`
npm run deploy          # deploy dist/ + src/edge/worker.js to Cloudflare Workers (dsh.1919114.xyz)
```

Chrome tests run in parallel (one persistent profile each); WebKit runs one test at a time because
Playwright's WebKit shares OPFS across profiles. Tests tagged `@network` reach live services
(`--grep-invert @network` skips them).

## CI and deployment (`.github/workflows/ci.yml`)

Pushes to `main` and pull requests run typechecking, VM and Cloudflare tests, and Chrome and WebKit end-to-end tests. Browser tests serve the newly built distro files locally. Each browser job includes its supported network tests. A live-service failure can block deployment.

A passing push to `main` uploads the distro files to R2 and deploys the same site artifact to Cloudflare Workers. The production environment needs `CLOUDFLARE_API_TOKEN` with R2 and Workers deployment access and `CLOUDFLARE_ACCOUNT_ID`. Pushes deploy the site with the existing Wisp container. A manual run on `main` also applies the container configuration.

The R2 bucket serves immutable files directly from its custom domain (`https://cdn.dsh.1919114.xyz`, 0 Worker invocations). The build hard-links the checked prebuilds and the npm FFmpeg assets into the preview under their published names, and writes the VFS image and upstream `lazy/` chunks alongside them. Each published filename includes 16 hex characters of its content SHA-256. Upstream lazy chunks use their full digest. The build lists the keys in `dist/.assetsignore`; Wrangler excludes them from Workers Static Assets and `npm run upload:r2` uses the same list to upload missing objects. `npm run deploy` uploads first, then deploys the Worker. The VM manifest points to the immutable package index and `distrosBase`, and the service worker precaches the index and VFS image directly from `distrosBase` for offline startup.

The LibreOffice prebuild comes from the pinned `vendor/dsh-libreoffice-kit` source with `patches/dsh-libreoffice-kit.patch`, packed as a single gzipped tar archive at `prebuilds/libreoffice.tar.gz` (~44 MiB, no Git LFS required) containing `libreoffice.json`, `libreoffice.cjs`, `libreoffice-data.metadata`, `libreoffice.data`, and `libreoffice.wasm`. The Office sub-Worker streams and decompresses it on demand alongside the shared `fonts.tar.gz` archive. To replace the engine, repack those five files into `prebuilds/libreoffice.tar.gz` (with `libreoffice.json` first) and update `prebuilds/SHA256SUMS`.

### Updating guest filesystem prebuilds

`npm run prebuilds:update` writes the core image, four compressed archives, and the package index directly under `prebuilds/`. `python.tar.gz` supplies the interpreter and standard library. `python-packages.tar.gz` supplies third-party libraries, including NumPy, pandas, openpyxl, python-docx and python-pptx. `poppler-utils.tar.gz` supplies Poppler commands such as `pdftotext`, `pdftoppm` and `pdfinfo`. `fonts.tar.gz` supplies the same font files to LibreOffice, Poppler rendering and Matplotlib through a single cacheable URL. Reading PDF metadata or running standard-library Python does not fetch the font bundle. `index.json` lists archive URLs, byte lengths, full SHA-256 digests, commands and filesystem links under the archive names `python`, `python-packages`, `poppler-utils`, and `fonts`.

The `# guest-inputs` line in `prebuilds/SHA256SUMS` identifies the recipe. Its key hashes sorted input labels and values covering the guest source, build scripts, EROFS tool pins and patches, Zig version, npm kernel integrity, stripped kernel and checksum-pinned font sources. The checksum entries verify the LibreOffice files, guest files and package index. To verify the files independently, run `(cd prebuilds && shasum -a 256 -c SHA256SUMS)`.

`npm run prebuilds:check` checks the current inputs and outputs without rebuilding. CI runs it before building. A local build regenerates the guest files when the input key changes. To refresh just those files, run `npm run prebuilds:update` with Zig 0.17.1. Add `-- --force` to replace a damaged file or refresh packages from Debian and PyPI. Package repositories resolve dependencies during a refresh, so a forced rebuild can produce different bytes for the same recipe. Commit the recipe and its generated files together.

## DeepSeek account sign-in and the same-origin edge relay

API keys need nothing (`api.deepseek.com` allows CORS). `platform.deepseek.com`, `harness.deepseek.com` and
git hosts send no CORS headers, so those requests go through the same-origin `/_relay/*` routes served by
`src/edge/worker.js` on the same Cloudflare Worker as the PWA (zero CORS preflight). The relay path/URL is
fixed at build time: `DSH_RELAY=<path-or-url> npm run build` (default `/_relay`; empty disables). It admits
same-origin browser requests and loopback origins, and only forwards DeepSeek account paths and git
smart-HTTP to a host allowlist. Local `npm run serve` runs the exact same `handleRelay` function.

DeepSeek redirects sign-in only to `http://127.0.0.1:<port>/oauth/callback`. Locally the dev server's
callback page hands it to the app automatically; on `https://dsh.1919114.xyz/` (or an installed PWA) the
redirect lands on a dead loopback page and the app shows a "Finish DeepSeek sign-in" dialog where you paste
that address.

## Upstream patches (`patches/deepseek-harness.patch`)

Applied to `vendor/deepseek-harness` at `dsh-v0.2.3-alpha.3` (`841f76d3c`) via `npm run patch:upstream` (5 files, +18 / -5 lines):

- `WorkerHostOptions.sink` / `hydrate` (`webworker-runtime/src/worker-host.ts`, exports in `src/index.ts`).
- WebKit/Firefox `hasIntrinsicConstructor` fix in `core/tools/src/json-schema.ts`,
  `extensions/cordis-host-runner/src/guard.ts`, `ptc-runtime/ptc-runtime-node/src/json-wire.ts`.

The Node-shim gaps fixed in `src/worker/node-patches.ts` and the missing `rg` are good upstream PR
candidates for `webworker-runtime` as well.
