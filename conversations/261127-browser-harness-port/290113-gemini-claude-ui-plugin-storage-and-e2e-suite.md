# Handoff Note — 290113 · gemini · claude-ui-plugin-storage-and-e2e-suite

> Companion to `290110-gemini-claude-session-overview-and-architecture.md`. Covers the native UI plugin replacing the floating OPFS pill, the OPFS-only storage and workspace-path refactor, the Playwright E2E test suite, and reconciliation with GPT's mid-session UX bug hunt (`282300-gpt-diagnosed-workspace-ux.md`).

---

## 1. Native UI Plugin (`plugins/browser-workspace/`)

Gemini's Phase 1–2 floating "OPFS" pill (`src/pwa-tools.ts`, temporarily renamed `src/page/browser-panel.ts`) overlapped the mobile send button and plugin toggles and floated over modals. Per user request ("make opfs features blend in into the current UX"), Claude deleted the floating widget and built a native first-party-style Cordis client plugin packed directly into the VFS image.

### Packaging & Registration
- **Package**: `plugins/browser-workspace/package.json` (`@dsh-browser/browser-workspace`), declaring:
  - `main`: `lib/index.js`, `exports["./client"]`: `./lib/client.js`
  - `dsh.client`: `{ platform: "web", inject: ["@deepseek-ai/dsh-client-ui-settings", "@deepseek-ai/dsh-client-ui-settings-general", "@deepseek-ai/dsh-client-ui-context-menu"] }`
- **Host entry (`src/index.ts`)**: Minimal no-op Cordis plugin (`export const name = 'dsh-browser-workspace'; export function apply() {}`) so upstream's client-modules scanner discovers and serves the client bundle.
- **Build integration (`scripts/build.ts`, Step 2b & 3)**:
  - Compiles `src/client.tsx` as CJS with `react`, `react-dom`, and `@deepseek-ai/*` external, then wraps it in `window.__ModuleLoader__.load({ id, factory })`.
  - Adds `plugins/browser-workspace` to `workspaces` map and `rosterSet`, and inserts `{ insert: [{ id: 'dsh-browser-workspace', name: '@dsh-browser/browser-workspace' }] }` into `homePatch`.

### Upstream UI Integration Points (`plugins/browser-workspace/src/client.tsx`)
Uses upstream `@deepseek-ai/dsh-client-ui-primitives/client` (`Button`, `Input`, `Modal`) and CSS custom properties (`--dsw-alias-*`), auto-localized for Chinese (`/^zh\b/i`) and English:
1. **Settings → General → Data (`settings.general.group.data.item`, `order: 5`)**:
   - `StorageRow`: Displays `OPFS` or `MEMORY` badge, description, persisted file count + byte size, and `navigator.storage.persisted()` status. Listens to `window` event `dsh-browser:storage-changed` to refresh live after imports.
   - `ImportRow`: File/ZIP picker importing into `~/workspaces/default`, dispatching `dsh-browser:storage-changed`.
   - `ExportRow`: Downloads `~/workspaces/default` as `dsh-workspace.zip`.
   - `ResetRow`: Confirmation `Modal` calling `resetStorage()` then `location.reload()`.
2. **Files Panel Folder Context Menu (`contextMenus.register`, `target: 'directory'`, `order: 800`)**:
   - Resolves the session's active `workingDirectory` and enables actions for any directory under `/dsh/home` or `/dsh/workspace`:
     - **上传文件到此处… (Upload files here…)** → transient `<input type="file" multiple>`, unpacks `.zip` or writes raw files directly into the clicked folder, dispatches `dsh-browser:storage-changed`.
     - **下载为 ZIP (Download as ZIP)** → zips that specific folder as `<folderName>.zip`.
3. **Sign-In Overlay (`shell.overlay`)**:
   - `FinishSignInModal`: Subscribes via `useSyncExternalStore` to `account-sign-in-started` control events (`rewritten: true`), prompting the user to paste the unreachable loopback callback URL on non-loopback hosts (GitHub Pages / iOS Home Screen).

### Page ↔ Worker Control Channel
Kept completely separate from upstream's `WorkerTunnel`:
- **`src/page/control.ts`**: Creates a `MessageChannel`, transfers `port2` in the very first `dsh-browser-ctrl` handshake frame before `connectWorkerHost`, and exposes typed `call()` + `onEvent()`.
- **`src/page/bootstrap.ts`**: Exposes `window.__DSH_BROWSER__` (used by `browser-workspace`, tests, and DevTools console), adds `visibilitychange` (`hidden`) + `pagehide` flush listeners, and delegates ZIP packing/unpacking to `src/page/workspace-zip.ts` (`fflate`).
- **`src/worker/workspace-ops.ts`**: Implements `flush`, `storageStatus` (`persistedUsage()` walking `/dsh/home` + `/dsh/workspace`, excluding the packed app image), `resetStorage`, `writeFile`, `readFile`, `exportDirectory(dir?)`, `importFiles(files, dir?)` with `safeRelativePath()` traversal protection and persisted-root validation.

---

## 2. Storage & Default Workspace Refactor (`src/worker/opfs-mirror.ts`)

1. **IndexedDB Fallback Removed**: Per user instruction ("seems we only need to support OPFS backend, IDB is not actually required"), Claude removed Gemini's entire `IdbMirror` implementation (~150 lines). `createDurableMirror()` now probes OPFS `FileSystemSyncAccessHandle` (`probeOpfsSync()`) and falls back directly to `MemoryOnlyMirror` (`backend: 'memory'`), which `StorageRow` surfaces with a warning.
2. **Default Workspace Moved to `~/workspaces/default`**:
   - Per user request ("put a `~/workspaces` and point the default workspace to `~/workspaces/default`"), `seedDefaultWorkspaceIfMissing()` creates `/dsh/home/workspaces/default/README.md` and writes `/dsh/home/storages/workspace.json` (`version: 2`, `title: 'default'`, `path: '/dsh/home/workspaces/default'`).
   - Legacy `/dsh/workspace/` remains in `PERSISTED_PREFIXES` and `PERSISTED_ROOTS` so existing users' data is not silently dropped.
3. **`home/cordis.patch.yml` Mirrored & Guarded**:
   - Previously Gemini skipped `home/cordis.patch.yml`, causing user settings edits and installed plugins to vanish on reload.
   - Now persisted in OPFS, and during `hydrate()` restored **only if** `keepsBrowserRows(buf)` passes (`BROWSER_PATCH_MARKERS = ['compression: none', 'fetchProvider: deepseek-fetch-api']`); otherwise the packed image's copy wins so browser-required Loader overrides can never be lost.
4. **POSIX Mode Persistence**: Unchanged design — `.dsh-modes.json` inside `dsh-vfs-v1` preserves `0o600` on `.credentials.yaml` and `0o755` on directories.

---

## 3. Unified Playwright E2E Suite (`tests/e2e.mjs`)

Replaced Gemini's 3 credential-injecting scripts (`verify-phase1.mjs`, `verify-phase2.mjs`, `verify-live-pages.mjs`) with a self-contained, zero-credential Playwright suite (`npm test`, supports `E2E_ENGINES=chrome|webkit` and `E2E_ONLY=name1,name2`):
- **Scripted Anthropic SSE Mock (`mockModel`)**: Intercepts `https://api.deepseek.com/**` via `page.route` to return deterministic text and `tool_use` SSE streams and capture `tool_result` frames.
- **Fixtures**: `tests/fixtures-sample-pdf.b64` (2-page PDF for `pdftotext` testing).
- **Playwright Resolution**: Auto-discovers Playwright from `PLAYWRIGHT_ROOT`, `../deepseek-harness`, or `../deepseek-harness-web`.
- **18 Total Scenarios** (18 in Chrome; 5 in WebKit iPhone 13 because WebKit doesn't route Worker fetches through `page.route`):
  - **Both Chrome & WebKit (5)**: `boot` (OPFS + `Symbol.dispose`), `upload` (composer file attach without `上传失败`), `settings` (Data rows + ZIP download; clicks mobile sidebar toggle on WebKit), `defaultWorkspace` (`~/workspaces/default` + `workspace.json`), `persistence` (reload keeps workspace file + API key).
  - **Chrome-Only (13)**: `turn` (mocked chat), `search` (`glob` + `grep` via `just-bash` `rg`), `permissions` (full 3-mode matrix: 仅可查看 / 工作区内修改 / 完全权限 × `write` + `bash` inside/outside workspace), `filesMenu` (right-click folder upload + download ZIP), `terminal` (open xterm, run shell command, verify VFS file), `shellFeatures` (`for` loop + `awk` pipe), `curl` (live `https://api.github.com/zen` → `200`), `python` (`numpy` auto-load + file write + `pip install tabulate`), `pdftotext` (`-f 2 -` + default `.txt` + `grep`), `gitPermissions` (read-only blocks `git init`/`commit` with `EACCES`), `gitTerminal` (`git init/config/add/commit/log` in xterm), `signIn` (loopback authorize popup + BroadcastChannel forged callback `state mismatch`), `signInPaste` (LAN non-loopback origin + native paste modal `state mismatch`).
- **WebKit Isolation Workaround**: Playwright's WebKit can retain OPFS across temporary profiles, so the runner calls `__DSH_BROWSER__.resetStorage()` before every WebKit scenario.
- **Note on `archive.ts`**: Claude verified `zip`/`unzip`/`gzip`/`gunzip` via ad-hoc Playwright script during the grace period; a dedicated `archive` scenario has not yet been added to `tests/e2e.mjs`.

---

## 4. Reconciliation with GPT's Mid-Session Bug Hunt (`282300-gpt-diagnosed-workspace-ux.md`)

Another agent (GPT) audited the working tree mid-session and filed 3 reproduced UX issues. Current status as of Claude's final build `7ed8266a3ead`:

| GPT Issue | Current Status | Notes / Next Action |
|---|---|---|
| **#1: Reload loses workspace data in ephemeral WebKit** (`createDurableMirror` falls back to `MemoryOnlyMirror` when OPFS probe fails; message only warned about closing page) | **Partially mitigated** | Claude updated both Chinese & English `storageMemory` copy in `plugins/browser-workspace/src/client.tsx` to explicitly say "刷新或关闭页面后数据会丢失 / data is lost on reload or when the page closes". Reload durability itself remains memory-only in ephemeral WebKit (because IDB fallback was intentionally removed per user direction). |
| **#2: Second open tab downloads incomplete workspace ZIP / OPFS race** (two tabs run independent Workers & `MemoryVfs` over one OPFS dir) | **Still Open (Top Priority)** | Identified as Open Task #1 in `290013-claude-fixed-browser-pwa.md`: implement single-tab host ownership with Web Locks (`navigator.locks.request('dsh-browser-host', ...)`) so secondary tabs show "open in another tab" or request takeover instead of racing on OPFS. |
| **#3: Storage usage stays stale after Settings import** (`StorageRow` only fetched `storageStatus` on mount) | **Fixed** | `plugins/browser-workspace/src/client.tsx` now dispatches and listens to `window` event `dsh-browser:storage-changed` after both Settings `ImportRow` and Files-panel folder upload. |
| **Mobile WebKit `settings` test locator** | **Fixed** | `tests/e2e.mjs` now clicks `page.getByRole('button', { name: '打开侧边栏' }).last()` on WebKit before clicking `更多` → `设置`. |
