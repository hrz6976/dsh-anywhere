# Handoff · `dsh --web` Profile Audit & Browser PWA Port Plan

## Summary

Audited the installed DeepSeek Harness desktop build (**`0.2.2-rc.5`**, inside `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar`) module by module against the resolved `dsh --web` profile (`dsh-base` + `dsh-web-app` + 4 presets: `standard`, `ptc`, `minimal`, `cordis` — **198 active rows, 21 disabled rows**).

**Key conclusion:** Unlike rewriting a standalone loop from scratch (see [272256-gpt-built-web-workbench.md](272256-gpt-built-web-workbench.md)), porting the **actual upstream `dsh` Cordis core** to a 100% web-tech PWA (including iOS Safari Home Screen mode) is practical because `dsh` already separates pure-JS service interfaces from `*-local` Node implementations, and `dsh-client-connection` already exposes an injectable `globalThis.__DSH_TRANSPORT__` hook over a WHATWG `fetch`-shaped `/api` handler.

## Where to Find `dsh` Source Code
- **Installed Desktop App (`0.2.2-rc.5`, primary source audited here)**:
  - Archive: `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar`
  - All ~220 `@deepseek-ai/*` JS packages, `package.json` manifests, and `cordis.patch.yml` files live inside the archive at `dsh/node_modules/@deepseek-ai/`.
  - `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/dsh/node_modules/` contains only unpacked native addons (`node-pty`, `libreoffice-kit`, etc.).
- **Local Reference Git Checkout (older revision)**:
  - `/Users/hrz/Documents/GitHub/deepseek-harness-on-vue/ref_repos/deepseek-harness` (useful for reading original TypeScript source/docs alongside the newer compiled `0.2.2-rc.5` packages in `app.asar`).
- **Local User Profiles & State**:
  - `~/.dsh/profiles/` (active desktop/headless/tui profiles) and `~/.dsh/.credentials.yaml`.

---

## Settled Product & Technical Decisions

1. **Target runtime & Git layout**: 100% web-tech PWA installable on **iOS and Android** as well as desktop browsers (Dedicated Web Worker hosting the compiled `browser` Cordis profile; Cordis aligned to **4.1.0** matching `app.asar`). Development will live on a new **`browser` branch** in a dedicated git worktree **`dsh-browser`**.
2. **UI Shell**: Maximize `dsh web` fidelity by wiring upstream **`dsh-web-frontend` + `dsh-client-ui-*`** statically via Vite and connecting `window.__DSH_TRANSPORT__` over `MessageChannel` to the Dedicated Worker running `dsh-api-gateway`.
3. **Storage, Filesystem & Bash**:
   - **ZenFS (`@zenfs/core` + `@zenfs/dom` over OPFS)** shimming `node:fs` / `node:fs/promises` inside the Dedicated Worker (no `SharedArrayBuffer` / COOP+COEP required on iOS Safari 15.2+), allowing upstream `dsh-fs-local`, `dsh-storage-json`, `dsh-settings`, `dsh-workspace`, `dsh-credentials-local`, and `dsh-api-session-controller` to run with minimal changes.
   - **Thin IndexedDB plugins** for `dsh-session-persistence` (replacing `worker_threads`/`zlib` JSONL) and `dsh-session-query` (replacing `node:sqlite`; upgradeable later to `sqlite-wasm` + OPFS `AccessHandlePoolVFS`).
   - **`just-bash` (`just-bash/browser`, Vercel Labs)** bridged to ZenFS/OPFS to provide a pure-TypeScript sandboxed `bash` tool (`grep`, `sed`, `awk`, `cat`, `ls`, pipes, redirects) even on iOS/Android without WebContainers.
4. **Plugin-First Browser Replacements**:
   - Because everything in `dsh` is a Cordis plugin, replace Node-bound plugins cleanly with browser-native plugin equivalents rather than brittle global polyfills — starting with **`dsh-agent-browser`** (explicit initiator context, no `AsyncLocalStorage`), **`dsh-typert-loader-browser`** (static Vite-generated registry), and browser-adapted `dsh-llm-deepseek` / `dsh-subagent` (in-process only).
3. **LLM & Web Search/Fetch for Demo**:
   - Single provider path for demo: **Anthropic Messages API adapter** (`dsh-llm-deepseek` / Anthropic Messages protocol).
   - **CORS verified (2026-11-27)**: Both `https://api.deepseek.com/anthropic/v1/messages` and `https://api.deepseek.com/v1/chat/completions` return `HTTP 200` on `OPTIONS` preflight and echo `access-control-allow-origin`, `access-control-allow-headers`, and `access-control-allow-credentials: true` on both `OPTIONS` and `POST` — direct browser/iOS PWA calls work with **zero CORS proxy**.
   - Leverages **server-side `web_search` and `web_fetch`** via the Messages API to bypass browser CORS for basic web needs without a proxy (still need an authenticated call with an API key to confirm server-side `web_search`/`web_fetch` tool execution on `api.deepseek.com/anthropic`).
   - Arbitrary non-CORS / authenticated `web_fetch` deferred to an optional Chrome/Safari extension plugin.
4. **Host Commands & Host Filesystem**:
   - Browser extensions cannot run host OS commands (without a separate Native Messaging binary) and do not run in iOS Home Screen PWAs.
   - Planned as an **optional Local/Remote Companion** plugin (thin authenticated WebSocket RPC executor mounting `fs`/`shell`/`terminal`/`stdio-mcp` Cordis services when connected), so both desktop and iPhone PWAs can progressively upgrade without requiring a backend in base mode.
5. **Sandbox & Permissions (Deferred for Demo)**:
   - Skip `dsh-sandbox*`, `dsh-sandbox-policy`, `dsh-permission-presets`, `dsh-user-approval`, and `dsh-authorization` in the initial `browser` profile (OPFS is already browser-isolated per origin; approval/sandbox policies can be layered back in later, especially when the optional companion is added).
6. **In-Browser JS Execution (`run_js` / `dsh-ptc-runtime`)**:
   - No QuickJS-WASM needed since sandbox/permissions are skipped. Use **native JS (`new Function` / `AsyncFunction`) inside a disposable Blob Web Worker** with timeout + `AbortSignal` → `worker.terminate()` (matching `src/plugins/tools/run-js.ts`).
   - For iOS Safari reliability, spawn the eval/PTC Worker from the **main thread** and pass a `MessagePort` to the harness Worker (avoiding nested `blob:` Workers inside Workers).
   - For `dsh-ptc-runtime`, bridge tool calls into the PTC Worker over that `MessagePort` so agent JS can `await` harness tools directly.
7. **Error Recovery & Revision Control (Reused from This Repo)**:
   - Port the two-copy revision + transactional rollback pattern from `src/kernel/capability-package.ts` and `src/plugins/manager/activation.ts`:
     - Mutable working draft (`.plugins/<id>.js`) vs. atomic last-known-good snapshot (`.harness/capabilities/<id>/package.json` with `{ manifest, source }` and monotonic `version`).
     - 3-stage reload: **compile probe** (syntax/import errors fail before touching the live Fiber) → **mount & `fiber.await()`** (on `apply()` failure, unmount candidate, remount `previous.plugin`, and surface `hmrError`) → **atomic commit** only after activation succeeds.
     - Defer mid-turn reloads to `loop/safe-point`; on page reload, fall back to the last active revision without clobbering the broken draft.
     - Pair with `dsh-session-checkpoint-policy` for turn/workspace recovery.

---

## Module-by-Module Audit of `dsh --web` (198 Active Rows)

### Bucket 1: Works As-Is (Pure JS, 0 Node Imports) — ~95 modules
- **Core / Orchestration**: `cordis-plugin-timer`, `dsh-tools`, `dsh-tool-executor-native`, `dsh-system-prompt`, `dsh-session-projection`, `dsh-session-projection-cache`, `dsh-token-meter`, `dsh-compaction-image-offload`, `dsh-session-checkpoint-policy`, `dsh-spill-policy`, `dsh-tool-call-timeout-policy`, `dsh-agent-default-model`, `dsh-agent-preset-registry`, `dsh-agent-preset`, `dsh-persona`, `dsh-time-context`.
- **Service Interfaces**: `dsh-fs`, `dsh-fs-patch`, `dsh-storage`, `dsh-storage-domain`, `dsh-session-persistence`, `dsh-session-query`, `dsh-session-format`, `dsh-credentials`, `dsh-authorization`, `dsh-permission-presets`, `dsh-user-questions`, `dsh-commands`, `dsh-command-feedback`, `dsh-skill`, `dsh-mcp-manager`, `dsh-mcp-resources`, `dsh-session-title`, `dsh-session-title-first-prompt-llm`, `dsh-session-stats`, `dsh-session-turn-outline`, `dsh-session-reference`, `dsh-session-log-export`.
- **Tools & In-Process Subagents**: `dsh-tool-todo`, `dsh-tool-ask-user`, `dsh-tool-present`, `dsh-tool-working-directory`, `dsh-tool-schedule`, `dsh-tool-agent-team`, `dsh-agent-team`, `dsh-subagent-spawn-in-process`, `dsh-subagent-fork-in-process`, `dsh-tool-cordis`, `dsh-cordis-client-runner`.
- **RPC & Client UI**: `dsh-typert-registry`, `dsh-api-remote-access`, `dsh-api-job-controller`, `dsh-api-settings-controller`, `dsh-deepseek-llm-api-extensions`, `dsh-llm-deepseek-api-key`, plus **~58 `dsh-client-ui-*` modules** (`dsh-web-frontend/dist/` already ships `manifest.webmanifest` and iOS icons).

### Bucket 2: Trivial Vite Aliases / Shims — ~25 modules
Only import `node:crypto` (`randomUUID`), `node:path`, `node:buffer`, `node:util`, `node:os`, `node:events`, or `process.cwd()/platform`:
- `dsh-agent-loop`, `dsh-session`, `dsh-llm` (1-line `createRequire` reading `../package.json` `version`), `dsh-llm-retry`, `dsh-compaction-basic`, `dsh-user-approval`, `dsh-working-directory`, `dsh-sandbox-policy`, `dsh-jobs-local`, `dsh-goal`, `dsh-goal-round-driver`, `dsh-schedule`, `dsh-session-log-deepseek`, `dsh-repeat-tool-reminder`, `dsh-tool-fs`, `dsh-tool-fs-search`, `dsh-tool-str-replace-editor`, `dsh-tool-skill`, `dsh-api-gateway`, `dsh-api-workspace-files`, `dsh-api-workspace-controller`, `dsh-api-remotes`, `dsh-client-file-upload`, `dsh-client-ui-trajectory` (`node:events`), `dsh-client-ui-sidebar-documentpreview` (`url`).
- `dsh-api-session-controller` additionally calls `mkdir` (`node:fs/promises`) and `process.cwd()` — route through OPFS FS shim.

### Bucket 3: Real Core Blockers (Must Solve Up Front) — 5 items
1. **`dsh-agent` (`node:async_hooks` + `node:util/types`)**: Uses two `AsyncLocalStorage` instances (`initiators`, `initiatorRuns` in `lib/index.js:443-444`). A global variable breaks interleaved `await` across concurrent runs/subagents. Requires either patching `dsh-agent` for explicit context propagation or using a verified async-context shim tested under overlapping runs + error unwinding.
2. **`dsh-llm-deepseek`**: Imports `node:crypto`, `node:fs/promises`, `node:path` (local attachment reads). Route via `ctx.fs` (OPFS) or stub file-path reads for text-first demo.
3. **`dsh-subagent`**: Imports `node:fs` only in `out-of-process.js`. Tree-shake/stub `out-of-process.js` while keeping pure-JS `dsh-subagent-spawn-in-process` and `dsh-subagent-fork-in-process`.
4. **`dsh-typert-loader`**: Dynamically reads `package.json` from disk (`node:fs`, `node:module`). Replace with a Vite build-time plugin generating static Typert registrations into `dsh-typert-registry`.
5. **`dsh-host-webserver` + `dsh-client-modules` + `dsh-client-connection`**: Replace Node HTTP server + dynamic `window.__ModuleLoader__` chunk serving with a static Vite frontend bundle wired via `window.__DSH_TRANSPORT__` (`{ rpc, fetch, openStream, createWebSocket }`) over `MessageChannel` to the Dedicated Worker running `dsh-api-gateway`.

### Bucket 4: 1:1 Browser Storage & Workspace Adapters to Build
| Upstream Plugin | Browser Replacement |
|---|---|
| `dsh-fs-local`, `dsh-fs-sandbox` | `dsh-fs-opfs` (Worker OPFS `SyncAccessHandle`) |
| `dsh-storage-json` | `dsh-storage-idb` (IndexedDB) |
| `dsh-session-persistence-jsonl` | `dsh-session-persistence-idb` (IndexedDB append log) |
| `dsh-session-query-sqlite` | `dsh-session-query-idb` (v1 index; later `sqlite-wasm` OPFS) |
| `dsh-credentials-local` | `dsh-credentials-web` (IndexedDB / WebCrypto) |
| `dsh-settings`, `dsh-workspace` | `dsh-settings-idb`, `dsh-workspace-opfs` (direct `node:fs/promises` users) |
| `dsh-attachment-local`, `dsh-spill-local`, `dsh-file-reference-local`, `dsh-agent-instructions` | Thin OPFS adapters |
| `dsh-host-directory-picker-auto` | Virtual OPFS workspace + `<input type="file">` / ZIP import-export |

### Bucket 5: Dropped / Deferred for 100% Web Demo
- **Shell / PTY / OS Sandbox**: `dsh-subprocess-local`, `dsh-sandbox-local`, `dsh-bash-sandbox`, `dsh-pwsh-sandbox`, `dsh-tool-bash`, `dsh-tool-pwsh`, `dsh-terminal*`, `dsh-tool-*-persistent`, `dsh-api-terminal-controller`, `dsh-shell-env`, `dsh-ptc-runtime-node` *(replaced by native Blob-Worker `new Function` / `AsyncFunction` for JS execution, plus optional Local Companion for real host shell)*.
- **Node Profile / HMR / Marketplace**: `dsh-web-app*`, `dsh-host-webserver`, `dsh-hmr`, `dsh-client-hmr`, `dsh-config-editor`, `dsh-plugin-manager`, `dsh-plugin-market`, `dsh-plugin-package-inventory-deepseek`, `dsh-cordis-host-runner` *(future dynamic browser plugins: reuse OPFS Blob + `new Function` Safari fallback from `src/kernel/compile.ts`)*.
- **Web Fetch / Desktop / Native / Telemetry**: `dsh-web*`, `dsh-host-open-in-app`, `dsh-office-kit`, `dsh-tool-office`, `dsh-skill-office`, `dsh-deepseek-account`, `dsh-llm-deepseek-account`, `dsh-llm-pi-ai`, `dsh-otel`, `dsh-session-telemetry-otel`, `dsh-host-product-telemetry-otel`, `dsh-client-product-analytics`, `dsh-tool-workspace-dependencies`, `dsh-workspace-changes`.

---

## Phased Build Plan (Locked In)

1. **Phase 0 — Worktree & Extraction Setup**: Create branch `browser` and worktree `../dsh-browser`; set up Vite + Cordis 4.1.0 + ZenFS (`@zenfs/core`, `@zenfs/dom`) + `just-bash` + upstream `@deepseek-ai/*` package resolution.
2. **Phase 1 — Worker Kernel Spike**: Boot the `browser` Cordis profile in a Dedicated Worker with `dsh-agent-browser` (explicit initiator context), `dsh-session-persistence-idb`, `dsh-session-query-idb`, `dsh-typert-loader-browser`, ZenFS OPFS, `just-bash`, `run_js` (main-thread-spawned Blob Worker via `MessagePort`), and `dsh-llm-deepseek`. Verify interleaved subagent/initiator identity, live Anthropic Messages streaming, bash/fs edits, and reload persistence on WebKit & Chromium.
3. **Phase 2 — Upstream `dsh web` Frontend over `MessageChannel`**: Statically bundle `dsh-web-frontend` + `dsh-client-ui-*` and wire `window.__DSH_TRANSPORT__` (`{ rpc, fetch, openStream, createWebSocket }`) directly to the Dedicated Worker's `dsh-api-gateway`.
4. **Phase 3 — iOS/Android PWA Hardening & Optional Companion**: Service Worker offline app shell, `navigator.storage.persist()`, incremental turn flush + `visibilitychange` stream resume, ZIP/file import-export, transactional plugin HMR/rollback, and the optional WebSocket companion plugin.
