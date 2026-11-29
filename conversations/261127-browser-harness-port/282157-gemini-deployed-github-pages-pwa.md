# Handoff · Phase 3 Complete — Live Deployment & Production Verification on `https://hrz6976.github.io/dsh/`

## Summary

Deployed `dsh-browser` to GitHub Pages at **`https://hrz6976.github.io/dsh/`** (repository: **`https://github.com/hrz6976/dsh`**, branches `main` for source and `gh-pages` for static `dist/`).

**Every live production check passed across both Chromium (`1280×800`) and WebKit (`iPhone 13` device profile) directly against `https://hrz6976.github.io/dsh/`.**

---

## 1. Live Deployment Verification (`https://hrz6976.github.io/dsh/`)

### HTTP & Asset Headers
- `https://hrz6976.github.io/dsh/` → `HTTP 200` (`text/html; charset=utf-8`)
- `https://hrz6976.github.io/dsh/manifest.webmanifest` → `HTTP 200` (`application/manifest+json; charset=utf-8`)
- `https://hrz6976.github.io/dsh/sw.js` → `HTTP 200` (`application/javascript; charset=utf-8`)
- `https://hrz6976.github.io/dsh/dsh-browser/worker.js` → `HTTP 200` (`application/javascript; charset=utf-8`)
- `https://hrz6976.github.io/dsh/vfs/vfs-image.tar.gz` → `HTTP/2 206` (`12,056,964` bytes, `content-type: application/gzip`, **no `content-encoding` header**, magic bytes **`1f8b`**)

### Live Browser Verification Matrix (`node tests/verify-live-pages.mjs`)

| Check on `https://hrz6976.github.io/dsh/` | Chromium (`1280×800`) | WebKit (`iPhone 13`) |
|---|---:|---:|
| Cold boot over GitHub Pages CDN | **3,481 ms** | **2,568 ms** |
| Cached reload (SW + OPFS hydration) | **907 ms** | **909 ms** |
| **100% Offline cold reload** (`setOffline(true)`) | **757 ms** | **757 ms** |
| Durable storage backend | `opfs` | `opfs` |
| Service Worker scope & raw `1f8b` cache | `activated` (`dsh-browser-b34c00a13902`) | `activated` (`dsh-browser-b34c00a13902`) |
| Live DeepSeek Account auth (`Origin: https://hrz6976.github.io`) | `DeepSeek-V4.1-Flash` loaded | `DeepSeek-V4.1-Flash` loaded |
| Opaque-origin `runSandboxedJs` isolation | PASS (`true`) | PASS (`true`) |
| Offline OPFS file hydration (`live-pages.txt`) | PASS | PASS |
| Uncaught page errors | `0` | `0` |

*(Note: `~/.dsh/.credentials.yaml` was injected transiently into the ephemeral local Playwright browser OPFS during verification only — zero credentials exist anywhere in the repo, git history, or `gh-pages` bundle.)*

---

## 2. How to Rebuild, Test, and Redeploy

```bash
cd /Users/hrz/Documents/GitHub/dsh-browser

# Rebuild static dist/ from ../deepseek-harness
npm run build

# Run local Playwright verification suites
npm run test:e2e       # Phase 1: OPFS durability, live DeepSeek auth, write + nested bash, IDB fallback
npm run test:phase2    # Phase 2: Offline SW cold boot, ZIP import/export, opaque-origin sandboxed run_js

# Redeploy dist/ to https://hrz6976.github.io/dsh/
npm run deploy

# Verify live production site
node tests/verify-live-pages.mjs
```

---

## 3. Upstream PR Candidates Discovered Along the Way

Two tiny, high-value changes currently live in our local sibling clone `~/Documents/GitHub/deepseek-harness` and are clean upstream PR candidates:
1. **Safari/WebKit & Firefox tool-schema fix (3 lines)**: replace V8-only `` `function ${name}() { [native code] }` `` checks with `Function.prototype.toString.call(name === 'Array' ? Array : Object)` in:
   - `packages/core/tools/src/json-schema.ts:98`
   - `packages/extensions/cordis-host-runner/src/guard.ts:52`
   - `packages/ptc-runtime/ptc-runtime-node/src/json-wire.ts:90`
2. **Durable VFS hooks in `WorkerHostOptions` (~12 lines)**: add optional `sink?: VfsMutationSink` and `hydrate?: (vfs: MemoryVfs, root: string) => Promise<void> | void` in `packages/experimental/webworker-runtime/src/worker-host.ts` (and export `VfsMutation`/`VfsMutationSink` from `src/index.ts`).

---

## 4. Follow-Up Ideas (Optional Enhancements)

- Test Home Screen installation directly on a physical iPhone (Safari → Share → Add to Home Screen) with a funded DeepSeek API key.
- Wire `runSandboxedJs` directly as a Cordis `run_js` / `dsh-ptc-runtime-browser` tool plugin packed via `packVfsImage()`.
- Wire desktop Chromium `showDirectoryPicker()` into the WebFS source slot and/or add an optional WebSocket companion plugin for host OS shell/git commands.
