# Handoff · Refactored Browser PWA Plan (Built on Upstream `webworker-runtime`)

> Supersedes [272312-gemini-audited-web-profile.md](272312-gemini-audited-web-profile.md) after reviewing [282045-claude-reviewed-web-profile-plan.md](282045-claude-reviewed-web-profile-plan.md) and verifying against a fresh clone of upstream `deepseek-harness` (`~/Documents/GitHub/deepseek-harness`, HEAD `841f76d3c`, **`0.2.3-alpha.3`** / Cordis `4.2.0-alpha.2`) as well as the `0.2.2-rc.5` npm packages.

## 1. Verdict on Opus's Review

Opus's core finding is **100% verified** and fundamentally simplifies the project:

1. **Upstream already runs the unchanged `web` Cordis profile in one Dedicated Web Worker.**
   - `@deepseek-ai/dsh-experimental-webworker-runtime` (`packages/experimental/webworker-runtime`) provides `MemoryVfs` (Node-accurate including `bigint` stats and inode identity), `MODULE_PROXIES` for `node:*` and native stubs, pack-time Acorn AST lowering (`src/compile/transform.ts`) that transforms ESM→CJS with live bindings **and** injects `AsyncLocalStorage` snapshot/restore across `await`/`for await`/`yield`, a postMessage HTTP/stream tunnel (`TunnelServer` + `WorkerTunnel`) serving the real `dsh-host-webserver`, and `node:child_process.spawn` running a coreutils shell in child Workers with logical `landlock-run` confinement.
   - `@deepseek-ai/dsh-experimental-webworker-packer` (`packages/experimental/webworker-packer`) packs any profile into `vfs-image.tar.gz`, lazy page-chunk archives (`lazy/<sha256>.tar.gz`), and `home/`/`workspace/` overlays.
   - `apps/web` (`@deepseek-ai/dsh-web-frontend`) already has `build:preview` (`preview.html` + `src/preview.ts`), PWA `manifest.webmanifest` + iOS icons, Playwright E2E acceptance (`apps/web/tests/preview-boot.e2e.ts`), and a Cloudflare Pages preview workflow (`.github/workflows/build-preview-cloudflare.yml`).
2. **Every correction Opus raised holds up:**
   - **Drop manual porting of Buckets 2–4**: no `dsh-agent-browser` fork, no `dsh-typert-loader-browser`, no manual `__DSH_TRANSPORT__` rewiring, no ZenFS shim, no 8+ bespoke IDB/OPFS storage plugins, and no stripping of sandbox/approval rows (logical `landlock-run` already enforces workspace grants in the Worker).
   - **Keep `dsh-web*`**: `dsh-web`, `dsh-tool-web`, `dsh-web-search-deepseek`, and `dsh-web-deepseek-api` have zero Node imports, and `https://api.deepseek.com/v1/tools` passes CORS preflight (`200`).
   - **Fix `run_js` credential isolation**: running `new Function` in a same-origin Blob Worker would allow agent JS to read OPFS/IndexedDB (including `.credentials.yaml`) and exfiltrate secrets. It must run inside an opaque-origin `sandbox="allow-scripts"` iframe + restrictive CSP (`connect-src 'none'` by default).
   - **Clean refactor in `dsh-browser`**: the existing `browser` worktree (`2eddd51`) holds old Chrome-extension code (Cordis 4.0.1, Vue, Naive UI). Treat it purely as design reference and build `dsh-browser` from a clean tree.

---

## 2. Additional Findings from Upstream Source Inspection (`0.2.3-alpha.3`)

Inspecting the cloned monorepo uncovered five concrete details that sharpen the implementation plan:

1. **`dsh-session-query` requires ZERO replacement for v1.**
   - Both `dsh-base/cordis.patch.yml` (L157–161) and `dsh-web-app/cordis.patch.yml` (L27–30) configure `session-query-sqlite` with `openAt: never`. `ctx.sessionQuery` mounts and supports session listing, exact reads, titles, and lineage traces without ever importing `node:sqlite`. Only opt-in full-text content search would later need a browser index.
2. **Browser `homePatch` MUST override `web.fetchProvider`.**
   - `dsh-base/cordis.patch.yml` (L488–491) defaults `web` to `fetchProvider: http` (`dsh-web-fetch-http`), which hits browser CORS on third-party URLs.
   - Our browser `homePatch` (`PLATFORM_ENTRY_CONFIG` equivalent) must configure both:
     - `session-persistence-jsonl`: `{ compression: 'none' }` (already set upstream)
     - `web`: `{ fetchProvider: 'deepseek-fetch-api' }` (routes `web_fetch` through `https://api.deepseek.com/v1/tools/fetch` with CORS support, zero proxy/extension needed).
3. **Direct OPFS hydration is cleaner than tar-overlay round-tripping — and needs a POSIX `mode` sidecar.**
   - `MemoryVfs` already takes `{ sink?: VfsMutationSink }` in its constructor, `loadVfsImage(image, root, vfs)` already accepts a pre-constructed `MemoryVfs`, and `vfs.seed()` / `vfs.seedDirectory()` are silent (do not trigger `sink.record()`).
   - `worker-host.ts` does not yet expose `sink` or a pre-boot hydration hook on `WorkerHostOptions`. Adding two minimal options (in our custom worker wrapper or via an upstream PR):
     - `sink?: VfsMutationSink` — passed into `new MemoryVfs({ sink })` so every post-commit `write` (with `appendedFrom` for O(1) JSONL appends), `mkdir`, `remove`, and `chmod` under `/dsh/home` and `/dsh/workspace` mirrors asynchronously to OPFS (`FileSystemSyncAccessHandle` in the Dedicated Worker).
     - `hydrate?: (vfs: MemoryVfs, root: string) => Promise<void> | void` — runs after base/overlay seeding and before `appBoot.boot()`, hydrating OPFS directly via `vfs.seed()` without packing/inflating a tar archive on every boot.
   - **Critical edge case:** `dsh-credentials-local` checks POSIX owner-only mode (`0o600`) on `.credentials.yaml`, which OPFS does not store natively. The OPFS mirror must persist a small `modes.json` map (preserving `mutation.mode` per path) and pass `{ mode }` into `vfs.seed()` on hydration.
4. **Static-hosting `Content-Encoding` trap.**
   - Per `image-gzip.ts` and `.github/workflows/build-preview-cloudflare.yml`, `vfs-image.tar.gz` and `lazy/*.tar.gz` **must** be served as raw `application/gzip` with **no `Content-Encoding: gzip` header**, because the Worker validates magic bytes `1f 8b` and inflates via `DecompressionStream('gzip')`. Both the static host and our PWA Service Worker cache must preserve this invariant.
5. **iOS Safari / WebKit specifics to verify empirically in P0:**
   - **Memory & cold-boot budget (highest risk)**: `MemoryVfs` holds the inflated ustar archive in memory alongside the ~750 KB worker bundle and evaluated CJS modules. Measure exact compressed/raw image size, cold boot time, and Worker RSS on a real iPhone first.
   - **Minimum iOS baseline**: `Promise.withResolvers` is used in `worker-host.ts`, `client/index.ts`, and `client/client.ts` → **iOS 17.4+** baseline (or add a 5-line polyfill if supporting iOS 16.4–17.3).
   - **Nested module Worker** (`src/shell/process/host.ts:101`): `new Worker(self.location.href, { type: 'module' })` spawns per shell command. Modern iOS Safari supports it, and `host.ts` already includes `startInlineProcess()` if nested Workers prove too heavy on iOS memory.
   - **Transferable `ReadableStream`** (`client/client.ts:237` for file uploads): test on target iOS; fall back to `ArrayBuffer` if WebKit throws `DataCloneError`.
   - **Cold-launch PWA UX**: bypass `chooseWorkerHostSource()` by default (only show it when `?preview-fixture=...` is explicitly passed) so iPhone Home Screen launches go straight into the persistent OPFS workspace.

---

## 3. Target Architecture (`dsh-browser`)

```text
Main Thread (PWA Shell)
  ├── Static shell from @deepseek-ai/dsh-web-frontend (manifest.webmanifest, icons, SW)
  ├── Pre-Cordis bootstrap: connectWorkerHost() (bypassing preview chooser in PWA mode)
  ├── WorkerTunnel ◄── postMessage (HTTP + decoded Gateway Remote streams) ──► Host Worker
  └── Opaque-origin sandboxed iframe (sandbox="allow-scripts", CSP connect-src 'none')
        └── Disposable Eval / PTC Worker (run_js & dsh-ptc-runtime-browser via MessagePort)

Dedicated Host Worker
  ├── @deepseek-ai/dsh-experimental-webworker-runtime (createWorkerHost + MODULE_PROXIES)
  ├── MemoryVfs (base vfs-image.tar.gz + lazy chunk archives)
  │     ├── Boot hydrate: OPFS /home + /workspace + modes.json → vfs.seed()
  │     └── Write-behind: VfsMutationSink → OPFS SyncAccessHandle (O(1) appendedFrom)
  ├── Unchanged upstream `web` Cordis profile (dsh-base + dsh-web-app + presets)
  │     ├── homePatch: session-persistence-jsonl { compression: 'none' }
  │     ├── homePatch: web { fetchProvider: 'deepseek-fetch-api' }
  │     └── Browser-only plugins packed via packVfsImage():
  │           • dsh-browser-run-js / dsh-ptc-runtime-browser
  │           • dsh-browser-workspace-io (ZIP/file import-export + optional WebFS)
  │           • dsh-browser-companion (optional authenticated WebSocket host executor)
  └── Built-in child-Worker coreutils shell + logical landlock-run
        (deferred upgrade: plug just-bash behind shell/process/child.ts if needed)
```

### Explicitly Dropped / Deferred from the First Plan
- **Dropped**: ZenFS (`@zenfs/core`, `@zenfs/dom`), `dsh-agent-browser` fork, `dsh-typert-loader-browser`, the 8+ bespoke IDB/OPFS storage plugins, manual stripping of sandbox/approval rows, Chrome/Safari extension for `web_fetch`, and porting old `src/kernel` extension code.
- **Deferred (only if empirical need arises)**:
  - `just-bash` — revisit only if agent coding workflows hit missing loops/conditionals/`awk`/`jq`; wire behind `shell/process/child.ts` so `landlock-run` and Worker `SIGKILL` stay intact.
  - Full-text session search (`dsh-session-query-idb` / `sqlite-wasm`) — `openAt: never` already keeps `ctx.sessionQuery` working for all non-FTS operations.
  - Dynamic in-browser plugin HMR + two-copy transactional rollback (keep old `src/kernel/capability-package.ts` & `activation.ts` as design reference only when user-authored browser plugins are added later).

---

## 4. Refactored Phased Execution Plan

### Phase 0 — Reproduce Upstream Preview & Measure iPhone Budget
- **Goal**: Prove the unchanged upstream preview stack end-to-end before writing custom code.
- **Steps**:
  1. In `~/Documents/GitHub/deepseek-harness`, run `pnpm install`, `pnpm run build`, and `pnpm --filter @deepseek-ai/dsh-web-frontend run build:preview` (recording exact `describePack()` stats: compressed/raw image size, package count, lazy archive sizes).
  2. Serve `apps/web/dist` (ensuring `application/gzip` without `Content-Encoding` on `.tar.gz`), and test `preview.html` in Chromium, WebKit (Playwright iPhone profile), and on a real iPhone over HTTPS.
  3. Configure a live DeepSeek API key via Settings → Models, switch `web.fetchProvider` to `deepseek-fetch-api`, and run a real turn exercising: file edit + shell command + `web_search` + `web_fetch` + subagent spawn.
- **Exit Gate**:
  - Live turn succeeds with all 4 capabilities working.
  - Recorded measurements: `vfs-image.tar.gz` compressed & raw bytes, cold boot time, and iPhone Safari Worker stability (no jetsam/OOM, nested shell Worker & file upload verified).
  - **Fallback branch**: If iPhone Safari OOMs on the full `web` image, trim optional bundles / non-browser packages in a custom `packVfsImage()` roster *first* before ever considering abandoning `webworker-runtime`.

### Phase 1 — Clean `dsh-browser` Repo + OPFS Persistence Layer
- **Goal**: Cleanly scaffold `dsh-browser` (pinned to upstream `0.2.3-alpha.3` or chosen release tag) with durable OPFS storage across reloads and cold launches.
- **Steps**:
  1. Reset the `browser` branch in `dsh-browser` to a clean workspace (preserving `conversations/`), consuming `@deepseek-ai/dsh-experimental-webworker-runtime`, `@deepseek-ai/dsh-experimental-webworker-packer`, and `@deepseek-ai/dsh-web-frontend` (or packing via a small build script calling `packVfsImage()` with our browser `homePatch`: `compression: 'none'` + `fetchProvider: 'deepseek-fetch-api'`).
  2. Build the OPFS persistence mirror (`OpfsVfsMirror` implementing `VfsMutationSink` + `hydrate(vfs, root)`):
     - Scoped strictly to `/dsh/home` and `/dsh/workspace` (ignoring `/dsh/node_modules`, `/dsh/tmp`, `/dsh/config`).
     - Uses OPFS `createSyncAccessHandle()` inside the Dedicated Worker, applying `appendedFrom` byte offsets for O(1) JSONL appends and maintaining a `modes.json` sidecar for POSIX mode bits (e.g., `0o600` on `.credentials.yaml`).
     - Wire into `createWorkerHost` (custom worker entry first; upstream PR to add `sink` + `hydrate` to `WorkerHostOptions`).
     - Call `navigator.storage.persist()` and flush on `visibilitychange` / `pagehide` (plus debounced idle flush).
  3. Bypass `chooseWorkerHostSource()` in default PWA boot so reload/cold launch opens directly into the hydrated workspace.
- **Exit Gate**: API key, settings, workspace file edits, and multi-turn JSONL sessions survive hard reload and app relaunch on Chromium and WebKit/iPhone.

### Phase 2 — Installable PWA Shell & Mobile Hardening
- **Goal**: Make `dsh-browser` a resilient offline-capable Home Screen app on iOS and Android.
- **Steps**:
  1. Reuse `manifest.webmanifest`, `apple-touch-icon.png`, and maskable icons from `dsh-web-frontend/dist`, serving `preview.html` as `index.html`.
  2. Add a Service Worker that precaches the app shell and caches `vfs-image.tar.gz` + `lazy/*.tar.gz` by content hash (preserving raw `application/gzip` with no `Content-Encoding` header!).
  3. Handle mobile tab suspension: flush OPFS mirror on `visibilitychange` (`hidden`), detect interrupted in-flight turns on resume, and verify responsive layout / keyboard insets on iPhone standalone mode.
- **Exit Gate**: Installs to iPhone Home Screen, cold-boots offline from Service Worker cache into existing workspace/sessions, and resumes cleanly after backgrounding.

### Phase 3 — Browser-Native Plugins & Optional Companion
- **Goal**: Fill the genuine browser-only feature gaps cleanly as Cordis plugins packed via `packVfsImage()`.
- **Steps**:
  1. **Sandboxed `run_js` (+ `dsh-ptc-runtime-browser`)**: Host disposable eval Workers inside an opaque-origin `<iframe sandbox="allow-scripts">` with strict CSP (`connect-src 'none'`), bridged to the Host Worker over a transferred `MessagePort` with timeout + `AbortSignal` → `worker.terminate()`. Zero access to OPFS, IndexedDB, or `.credentials.yaml`.
  2. **Workspace I/O**: ZIP / `<input type="file" webkitdirectory>` import and ZIP export of `/dsh/workspace` (using `fflate`, already in upstream's dependency set); optionally wire desktop Chromium File System Access API (`showDirectoryPicker`) into the reserved WebFS source slot.
  3. **Optional Local/Remote Companion**: Authenticated WebSocket RPC plugin mounting host `fs` / `shell` / `terminal` / stdio-MCP services when connected, leaving base PWA mode 100% serverless.

---

## 5. Current State & References

- **Cloned upstream repo**: `~/Documents/GitHub/deepseek-harness` (`master` @ `841f76d3c`, `0.2.3-alpha.3`, shallow `--depth 50`).
- **Key upstream reference files**:
  - `packages/experimental/webworker-runtime/src/worker.ts`, `worker-host.ts`, `storage/memory.ts`, `storage/types.ts`, `compile/transform.ts`, `shell/process/host.ts`, `shell/process/landlock.ts`, `client/index.ts`, `client/client.ts`
  - `packages/experimental/webworker-packer/src/pack.ts`, `repository.ts`, `bin.ts`, `rules.ts`
  - `apps/web/package.json`, `vite.config.ts`, `src/preview.ts`, `tests/preview-boot.e2e.ts`
  - `.github/workflows/build-preview-cloudflare.yml`
- **No repo code changed yet** (only this handoff written). Ready to execute **Phase 0** on approval.
