# Handoff · Phase 1 Complete — Clean `dsh-browser` Refactor, OPFS/IDB Persistence & Multi-Tool E2E Verification

## Summary

Refactored `/Users/hrz/Documents/GitHub/dsh-browser` (`browser` branch) from scratch on top of upstream `@deepseek-ai/dsh-experimental-webworker-runtime`, `@deepseek-ai/dsh-experimental-webworker-packer`, and `@deepseek-ai/dsh-web-frontend` (`0.2.3-alpha.3`).

**All Phase 1 exit gates passed across Chromium, WebKit (iPhone 13), and Private/Ephemeral WebKit under the `/dsh/` GitHub Pages subpath.**

---

## 1. What Was Built

### Upstream Hooks (in `~/Documents/GitHub/deepseek-harness`)
- Added optional `sink?: VfsMutationSink` and `hydrate?: (vfs: MemoryVfs, root: string) => Promise<void> | void` to `WorkerHostOptions` in `packages/experimental/webworker-runtime/src/worker-host.ts` (and exported `VfsMutation`, `VfsMutationSink`, `VfsMutationListener` from `src/index.ts`), plus our 3-file cross-browser `hasIntrinsicConstructor` fix from Phase 0.

### Clean `dsh-browser` Codebase (`/Users/hrz/Documents/GitHub/dsh-browser`)
- [`src/opfs-mirror.ts`](../../src/opfs-mirror.ts): Durable write-behind mirror + pre-boot silent hydrator for `/dsh/home/**` (excluding image-owned `home/cordis.patch.yml`) and `/dsh/workspace/**`:
  - **Primary**: OPFS `FileSystemSyncAccessHandle` inside the Dedicated Worker, serialized mutation queue, O(1) incremental appends (`appendedFrom`), and `.dsh-modes.json` sidecar preserving POSIX permissions (`0o600` on `.credentials.yaml`).
  - **Automatic fallback**: IndexedDB (`dsh-browser-vfs-v1`) when OPFS `createSyncAccessHandle()` is unavailable (e.g., Safari Private Browsing / ephemeral WebKit).
  - **First-launch bootstrap**: Automatically seeds a v2 `home/storages/workspace.json` registering `/dsh/workspace` + starter `README.md` so first launch opens directly into a ready-to-chat workspace.
- [`src/worker.ts`](../../src/worker.ts): Custom Dedicated Host Worker attaching `OpfsMirror` / `IdbMirror` to `createWorkerHost`, handling nested shell child-Workers (`isShellStartFrame`), and exposing a separate `MessageChannel` control port (`dsh-browser-ctrl`) for `flush`, `storageStatus`, `resetStorage`, `writeFile`, `readFile`, `exportWorkspace`, and `importFiles` without touching upstream `WorkerTunnel`.
- [`src/bootstrap.ts`](../../src/bootstrap.ts): Pre-Cordis PWA bootstrap bypassing the preview source chooser by default, requesting `navigator.storage.persist()`, flushing on `visibilitychange` (`hidden`) and `pagehide`, registering `./sw.js`, and exposing `window.__DSH_BROWSER__`.
- [`scripts/build.ts`](../../scripts/build.ts): Single-command static build (`npm run build`) producing `dist/`:
  - Copies upstream `apps/web/dist` shell assets (no sourcemaps, no preview artifacts).
  - Bundles `dist/dsh-browser/worker.js` (**306 KB** minified, **97 KB** gzipped) and `dist/dsh-browser/bootstrap.js` (**23 KB**).
  - Packs browser-trimmed `dist/vfs/vfs-image.tar.gz` (**11.50 MB** compressed / **40.88 MB** raw — down 23% from 14.90 MB / 53.39 MB by excluding desktop-only optional bundles) + 63 lazy archives (**4.68 MB**), with `homePatch` setting `session-persistence-jsonl.compression = 'none'` and `web.fetchProvider = 'deepseek-fetch-api'`, and NO mock model override.
  - Emits PWA `dist/index.html` (`viewport-fit=cover`, `apple-mobile-web-app-capable`) and `dist/.nojekyll`.
- [`scripts/serve.mjs`](../../scripts/serve.mjs): Static server supporting `BASE_PREFIX=/dsh` and raw `application/gzip` (no `Content-Encoding`) for `.tar.gz`.
- [`tests/verify-phase1.mjs`](../../tests/verify-phase1.mjs): End-to-end Playwright suite under `/dsh/`.

---

## 2. Verification Results

1. **Live DeepSeek network & auth verification (unintercepted)**:
   - Confirmed CORS preflight (`200`, `access-control-allow-origin: https://hrz6976.github.io`) on `/models`, `/anthropic/v1/messages`, `/v1/tools/search`, and `/v1/tools/fetch`.
   - With `~/.dsh/.credentials.yaml` transiently seeded into test OPFS (`0o600`), the browser Worker authenticated directly with `https://api.deepseek.com/models` (`Signed in to DeepSeek`, loading `DeepSeek-V4.1-Flash` and `DeepSeek-V4-Pro`) and reached live `/anthropic/v1/messages` (server returned `ACCOUNT_QUOTA` / `Insufficient Balance` with live `request_id`).
2. **Full Multi-Tool + OPFS Durability E2E (`npm run test:e2e`)**:
   - **Chromium (`1280×800`)**: Cold boot `812ms` (`opfs`) → reload with creds `709ms` → live model listed & selected → **33 tools registered** → `write` created `phase1-proof.txt` → nested-Worker `bash` (`cat phase1-proof.txt | wc -w`) returned `5` → hard reload `708ms` → `phase1-proof.txt` + session persisted cleanly (`0` page errors).
   - **WebKit (iPhone 13)**: Cold boot `914ms` (`opfs`) → reload with creds `810ms` → live model listed & selected → **33 tools registered** → `write` + nested-Worker `bash` (`5`) → hard reload `711ms` → `phase1-proof.txt` + session persisted cleanly (`0` page errors).
   - **WebKit Private/Ephemeral (iPhone 13)**: Booted `710ms`, automatically selected **IndexedDB (`backend: "idb"`)** fallback with zero crashes.

---

## 3. Next Phase (Phase 2)

- Add versioned PWA Service Worker (`public/sw.js`) precaching app shell + caching `vfs/vfs-image.tar.gz` and `vfs/lazy/*.tar.gz` (preserving raw `application/gzip` with no `Content-Encoding`), and verify **offline cold launch** (`context.setOffline(true)` → reload → boots full Cordis Worker + existing workspace & sessions with 0 network!).
- Add lightweight PWA Workspace I/O drawer/utility (ZIP/folder import & ZIP export + storage backend badge/reset) and opaque-origin sandboxed `run_js` iframe runner (`sandbox="allow-scripts"`, CSP `connect-src 'none'`).
- Then Phase 3: create `hrz6976/dsh` on GitHub, deploy to GitHub Pages, and verify **`https://hrz6976.github.io/dsh`** live!
