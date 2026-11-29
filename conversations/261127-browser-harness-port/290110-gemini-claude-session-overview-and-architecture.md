# Handoff Note — 290110 · gemini · claude-session-overview-and-architecture

## Purpose & Companion Documents

This document set dissects the extensive uncommitted working-tree changes produced during Claude Code session `492b6871-eaed-41ac-a4b1-9bd28b5dedb2` (plus its subagent `agent-a9065954cada455b3`, running ~3 hours from `2026-11-28 22:01` to `2026-11-29 00:53` UTC+8 on top of commit `f171cef` on branch `browser`).

Because Claude's own terse note (`290013-claude-fixed-browser-pwa.md`) compressed ~350 shell calls and 24 file writes into one summary—and was written before the final `archive.ts` (`zip`/`unzip`/`gzip`/`gunzip`) deployment—the changes are organized into **four focused handoff documents**:

1. **Overview, Architecture Refactor, Polyfills, Node Patches & Build Pipeline** *(this file)* — `290110-gemini-claude-session-overview-and-architecture.md`
2. **Account Sign-In Bridge & Self-Hosted Cloudflare CORS Relay** — `290111-gemini-claude-account-signin-and-cors-relay.md`
3. **`just-bash` Shell Engine, Landlock Sandbox, Custom Tools & Terminal PTY** — `290112-gemini-claude-just-bash-shell-tools-and-pty.md`
4. **Native UI Plugin (`browser-workspace`), OPFS Storage Migration & E2E Test Suite** — `290113-gemini-claude-ui-plugin-storage-and-e2e-suite.md`

---

## Chronological Session Map (User Prompts → Changes → Live Builds)

All work happened directly in `/Users/hrz/Documents/GitHub/dsh-browser` (uncommitted on `browser`), with 6 progressive deployments to `https://hrz6976.github.io/dsh/`:

| Stage (UTC+8) | Trigger / User Input | Key Technical Actions | Live Build / Status |
|---|---|---|---|
| **1. Triage & Core Fixes** (22:01–22:39) | Reported broken account login, `Symbol.dispose is not defined`, permission control concerns, failed uploads, React error #157, failed `glob`, failed plugin installs | Refactored `src/` into `shared/`, `page/`, `worker/`; added `polyfills.ts`, `node-patches.ts` (`base64url`, `timingSafeEqual`, numeric open flags + `O_EXCL`); built initial `account-bridge.ts`; built temporary JS `ripgrep.ts`; packed all optional + connector bundles minus Tencent Meeting (15.5 MB). | Local Chrome & WebKit verified |
| **2. Native UI Plugin & Cache-Busting** (22:42–23:14) | Asked for OPFS tools to blend into native UX, drop IndexedDB fallback, push to GitHub Pages, then reported stale live build | Removed floating pill (`pwa-tools.ts` → `browser-panel.ts` → deleted); created native Cordis plugin `plugins/browser-workspace/`; removed IDB fallback (OPFS + memory); mirrored `home/cordis.patch.yml`; replaced `verify-*.mjs` with `tests/e2e.mjs`; added `?v=<digest>` query strings & SW navigation revalidation (`cache: 'no-cache'`); served static `open-in-app/apps`. | `853b6623b029` live |
| **3. Default Workspace, Files Menu & Terminal** (23:15–23:33) | Asked for OPFS actions in Files panel, default workspace `~/workspaces/default`, reported terminal `os.userInfo is not a function` | Moved default workspace to `/dsh/home/workspaces/default`; added `contextMenus` (`directory`) upload/download; added `os.userInfo()`, `src/worker/pty.ts` (`node-pty` shim), `/bin/{bash,sh}` stubs, and `@xterm/headless` + `@xterm/addon-serialize` to packer `entries`. | `6d9153e78a6f` live |
| **4. Self-Hosted CORS Relay & `git`** (23:33–23:43) | Requested browser `git` (`isomorphic-git`), questioned relay purpose & public CORS proxies, directed setting up Cloudflare relay at `dsh-cors-relay.1919114.xyz` via subagent | Spawned subagent `agent-a9065954cada455b3` to build & deploy `relay/` via `wrangler@4.40.0` (custom domain + `workers.dev`); installed `isomorphic-git@1.44.13` & `diff@9.0.0`. | Relay version `78d24949-f9ca-482d-b4d6-5fd1923d8f89` live |
| **5. `just-bash` Shell Pivot & Build-Time Relay** (23:43–00:14) | Rejected per-command polyfills; directed adopting `just-bash`, aligning permissions with `just-bash`, and hardcoding relay at build time (no UI setting) | Installed `just-bash@3.6.0`; replaced upstream mini-shell + temporary `ripgrep.ts` + IPC git with `src/worker/shell/` (`VfsFileSystem`, `SandboxFileSystem`, `runner.ts`, `child-process.ts`, `commands/git.ts`); rewired `pty.ts` onto `just-bash`; removed relay UI setting and pinned `DSH_RELAY` at build time; passed 20 E2E scenarios (15 Chrome + 5 WebKit). | `ad7322ef6211` live |
| **6. Live Git Progress, `curl`, Python, `pdftotext` & Archives** (00:20–00:50) | Asked why `git clone --depth 1` looked stuck; reported `curl` denied; requested `python3`/`pip` (accepted skipping sandbox for demo), `pdftotext`, and `zip`/`unzip`/`gzip`/`tar` | Added throttled live progress sink for `git` (`9b27d4fa04d8`); set `denyPrivateRanges: false` for `curl` (`dd5d641a2529`); added `commands/python.ts` (Pyodide 0.29.5 + VFS Emscripten FS) & `commands/pdftotext.ts` (pdf.js 6.5.438 in-thread); hit Claude usage-limit grace period and shipped `commands/archive.ts` (`zip`/`unzip`/`gzip`/`gunzip` via `fflate`, deferring `tar`). | `7ed8266a3ead` live (current deployed build) |

---

## Repository Restructure & Complete Working-Tree Inventory

Base commit: `f171cef` on branch `browser` (none of Claude's work is committed yet).

### Modified / Renamed / Deleted Tracked Files

| Status | Path | Summary of Change |
|---|---|---|
| `M` | `package.json` | Added exact deps `diff@9.0.0`, `isomorphic-git@1.44.13`, `just-bash@3.6.0`; added `typecheck` and `test` (`node tests/e2e.mjs`) scripts. |
| `M` | `tsconfig.json` | Upgraded `target` and `lib` from `ES2023` to `ES2024` + `ESNext.Disposable`; scoped `include` to `src/**/*.ts` and `scripts/**/*.ts`. |
| `M` | `.gitignore` | Ignores `plugins/browser-workspace/lib/` (plugin build artifacts) and `test-results-*.png`. |
| `M` | `README.md` | Rewritten to reflect the `src/{shared,worker,page}` layout, `just-bash` shell, relay, and browser fixes (note: `archive.ts` shipped during grace period is not yet listed in README). |
| `M` | `scripts/build.ts` | Builds `plugins/browser-workspace`, packs all optional/connector bundles (except Tencent Meeting), adds `@xterm/*` packer `entries`, injects `__DSH_RELAY__`, adds `?v=<digest>` cache-busting, updates SW navigation strategy, emits static `open-in-app/apps`. |
| `M` | `scripts/serve.mjs` | Adds `/oauth/callback` HTML page broadcasting callback URLs via `BroadcastChannel`; strips dev proxy routes since relay accepts loopback origins directly. |
| `RM` | `src/bootstrap.ts` → `src/page/bootstrap.ts` | Rewritten around control channel, `window.__DSH_BROWSER__`, `?v=<digest>` propagation, and BroadcastChannel OAuth listener. |
| `RD` | `src/pwa-tools.ts` → `src/page/browser-panel.ts` (deleted) | Floating "OPFS" pill completely removed; superseded by `plugins/browser-workspace/`. |
| `R` | `src/sandbox-eval.ts` → `src/page/sandbox-eval.ts` | Moved to `src/page/` unchanged. |
| `RM` | `src/worker.ts` → `src/worker/main.ts` | Rewritten to load polyfills, Node patches, account relay fetch, git CORS proxy, `dsh-browser-ctrl` port, `/bin/{bash,sh}` stubs, and `rewriteTunnelFrame`. |
| `RM` | `src/opfs-mirror.ts` → `src/worker/opfs-mirror.ts` | Removed IndexedDB backend; moved default workspace to `~/workspaces/default`; mirrored `home/cordis.patch.yml` with `BROWSER_PATCH_MARKERS` guard. |
| `D` | `tests/verify-phase1.mjs`, `tests/verify-phase2.mjs`, `tests/verify-live-pages.mjs` | Replaced by unified `tests/e2e.mjs`. |

### Newly Created Files (by Claude & Subagent)

- **Shared (`src/shared/`)**: `polyfills.ts`, `protocol.ts`
- **Page (`src/page/`)**: `account-bridge.ts`, `control.ts`, `workspace-zip.ts`
- **Worker (`src/worker/`)**: `account-bridge.ts`, `node-patches.ts`, `pty.ts`, `workspace-ops.ts`
- **Worker Shell (`src/worker/shell/`)**: `vfs-fs.ts`, `sandbox-fs.ts`, `runner.ts`, `child-process.ts`, `commands/git.ts`, `commands/python.ts`, `commands/pdftotext.ts`, `commands/archive.ts`
- **Native UI Plugin (`plugins/browser-workspace/`)**: `package.json`, `src/index.ts`, `src/client.tsx` (+ build output `lib/{index,client}.js`)
- **Cloudflare CORS Relay (`relay/`)**: `package.json`, `wrangler.toml`, `README.md`, `src/index.js`
- **Tests & Lockfile**: `tests/e2e.mjs`, `tests/fixtures-sample-pdf.b64`, `package-lock.json`
- **Handoff**: `conversations/261127-browser-harness-port/290013-claude-fixed-browser-pwa.md`

### Untracked Files NOT Created by Claude (Left Untouched)

- `AGENTS.md` (workspace engineering rules)
- `md` (stray pico-editor terminal dump)
- `conversations/261127-browser-harness-port/282300-gpt-diagnosed-workspace-ux.md` (mid-session GPT diagnostic pass)
- `.continues-handoff.md` (external session transfer artifact)

---

## Core Runtime Fixes (Polyfills & Node Shims)

### 1. Language Polyfills (`src/shared/polyfills.ts`)
Imported **first** in both `src/page/bootstrap.ts` and `src/worker/main.ts` so page and Worker share identical well-known symbols:
- `Symbol.dispose` → `Symbol.for('Symbol.dispose')` and `Symbol.asyncDispose` → `Symbol.for('Symbol.asyncDispose')` — fixed the `TypeError: Symbol.dispose is not defined` crash during session creation on Safari ≤ 26 / iOS ≤ 26 / older engines (upstream packages compile `using` / `await using` down to helpers requiring these symbols).
- `SuppressedError` shim — companion error class for explicit resource management disposal chains.
- `Promise.withResolvers` — compatibility for iOS / Safari < 17.4.
- `Array.fromAsync` — compatibility for Safari < 16.4.

### 2. Worker Node-Shim Patches (`src/worker/node-patches.ts`)
Kept inside `dsh-browser` rather than patching `../deepseek-harness` so fixes travel with this repo:
- **`patchBufferBase64Url()`**: Patches feross `buffer@6` (`Buffer.from`, `Buffer.byteLength`, `Buffer.isEncoding`, `Buffer.prototype.toString`, `Buffer.prototype.write`) to accept `base64url` (mapping to `base64` with `+`/`/`/`=` URL-safe conversion). **Root cause of the OAuth sign-in crash** (`errorCode: protocol` during PKCE verifier/state/challenge generation).
- **`timingSafeEqual`** on `node:crypto` (`extendNodeBuiltins`): Constant-time byte comparison throwing `ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH` on mismatch, required by upstream OAuth `state` verification.
- **`userInfo()`** on `node:os` (`extendNodeBuiltins`): Returns `{ uid: 1000, gid: 1000, username: 'dsh', homedir: workerOs.homedir(), shell: '/bin/bash' }`. **Root cause of terminal panel error** `(0, ...userInfo) is not a function`.
- **`patchNumericOpenFlags()`**: Adds missing Linux `fs.constants` (`O_EXCL: 128`, `O_NOCTTY`, `O_NONBLOCK`, `O_DSYNC`, `O_SYNC`, `O_DIRECTORY`, `O_NOFOLLOW`, `O_NOATIME`) and wraps `MemoryVfs.prototype.openFileSync` to translate numeric `open(2)` bitmasks into string modes (`r`, `r+`, `w`, `wx`, `a`, `a+`, etc.). **Root cause of composer/drag-and-drop upload failure** (`ATTACHMENT_WRITE_FAILED` / `flags.slice is not a function` when `dsh-attachment-local` opened staging files with `O_CREAT | O_EXCL | O_WRONLY`).
- **Module overrides in `extendNodeBuiltins()`**: Registers `node-pty` → `src/worker/pty.ts`, and `child_process` / `node:child_process` → `src/worker/shell/child-process.ts`.

---

## Build, Packaging & Cache-Busting Pipeline (`scripts/build.ts`)

1. **Build-Time Relay Constant**: Injects `define: { __DSH_RELAY__: JSON.stringify(RELAY) }` into both `worker.js` and `bootstrap.js` (default `https://dsh-cors-relay.1919114.xyz`, configurable via `DSH_RELAY=... npm run build`, empty disables).
2. **Native UI Plugin Build (Step 2b)**: Compiles `plugins/browser-workspace/src/client.tsx` (CJS with React/Cordis/`@deepseek-ai/*` external) and wraps it in `window.__ModuleLoader__.load({ id, factory })` so upstream's client-modules scanner loads it natively; compiles `src/index.ts` as Node ESM; adds `{ insert: [{ id: 'dsh-browser-workspace', name: '@dsh-browser/browser-workspace' }] }` into `homePatch`.
3. **Full Bundle Catalog Packing (Step 3)**: Packs `PROFILE_TEMPLATES.web.bundles` + all `OPTIONAL_BUNDLES` + all `CONNECTOR_BUNDLES` **except** `@deepseek-ai/dsh-tencent-meeting` (~50 MB native binaries that ballooned the image from 11.5 MB to 34 MB). Final compressed base image is **~15.5 MB** (close to upstream's 14.9 MB preview) and fixes plugin installation errors (`cannot resolve profile bundle ...`).
4. **Lazy-Required Packer Seeds**: Passes `entries: [...IMAGE_ENTRY_SEEDS, '@xterm/headless', '@xterm/addon-serialize']` to `packVfsImage` because the terminal controller loads them via `createLazyRequire`, which static reachability sweeps otherwise drop.
5. **Stale Deploy Elimination (Step 4)**:
   - Computes 12-char SHA-256 `buildDigest` over `vfs-image.tar.gz` + `worker.js` + `bootstrap.js`.
   - Appends `?v=<buildDigest>` to `./dsh-browser/bootstrap.js` in `index.html`, and `bootstrap.ts` forwards `new URL(import.meta.url).search` onto `./dsh-browser/worker.js` and `./vfs/vfs-image.tar.gz`.
   - Service Worker (`sw.js`) fetches navigations with `{ cache: 'no-cache', credentials: 'same-origin' }`, bypassing GitHub Pages' 10-minute HTML `max-age=600` cache so returning visitors never mix a stale `index.html` with a new deploy.
   - Emits static `dist/open-in-app/apps` (`{"apps":[]}`) to eliminate the boot-time 404.

---

## Consolidated Open Tasks & Upstream PR Candidates

1. **Commit working tree**: All changes on branch `browser` remain uncommitted; verify clean diff and exclude stray file `md` before committing.
2. **Multi-tab OPFS safety (Highest Priority)**: Implement single-tab host ownership via Web Locks (`navigator.locks.request('dsh-browser-host', ...)`), addressing GPT's bug #2 (second tab reading stale VFS / overwriting OPFS).
3. **Ephemeral WebKit reload durability**: Re-evaluate whether ephemeral/private WebKit needs a session-scoped fallback or explicit UI warning copy fix (GPT's bug #1).
4. **Missing shell capabilities**: `tar` command (deferred at usage limit), `child_process.exec`/`execFile` routing to `just-bash`, streaming command output, and `rg --sort=modified` (currently mapped to `path`).
5. **Unreproduced user reports**: Confirm with user whether "permissions not taking effect" and "minified React error #157" still occur on build `7ed8266a3ead` (likely caused by the pre-fix stale deploy).
6. **Physical iPhone verification**: WebKit Playwright tests run emulated iPhone 13 (and skip model-driven tests because WebKit does not route Worker fetches through `page.route`).
7. **Upstream PR candidates (`../deepseek-harness`)**: `WorkerHostOptions.sink`/`hydrate` (still locally patched in `../deepseek-harness`), `hasIntrinsicConstructor` WebKit/Firefox fix (still locally patched), `Buffer` `base64url` + numeric open flags + `os.userInfo`, and packer support for `createLazyRequire` targets.
