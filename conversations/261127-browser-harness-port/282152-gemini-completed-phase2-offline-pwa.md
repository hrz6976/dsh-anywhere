# Handoff · Phase 2 Complete — Offline PWA Service Worker, ZIP Workspace I/O & Opaque-Origin Sandboxed `run_js`

## Summary

Completed Phase 2 of `dsh-browser` with **100% pass rate across both Chromium and WebKit (iPhone 13)**, including a **true offline cold launch** (local HTTP server shut down + `context.setOffline(true)` → reloads `/dsh/` and boots the full Cordis Worker + OPFS workspace in **~709 ms** with zero uncaught errors).

---

## 1. What Was Built

1. **Build-Generated Versioned PWA Service Worker (`dist/sw.js`, emitted by [`scripts/build.ts`](../../scripts/build.ts))**:
   - Content-hashed cache namespace (`dsh-browser-<sha256-12>`), automatic purge of stale caches on `activate`, `skipWaiting()` + `clients.claim()`.
   - Precaches the full app shell, PWA icons, `manifest.webmanifest`, `dsh-browser/bootstrap.js`, `dsh-browser/worker.js`, and `vfs/vfs-image.tar.gz` — preserving raw `application/gzip` (`1f 8b`, **no `Content-Encoding` header**) so `DecompressionStream('gzip')` succeeds offline.
   - Network-first for navigation (falling back to cached `./index.html` offline), cache-first with runtime cache fill for static assets and lazy chunk archives (`vfs/lazy/*.tar.gz`), and clean `503 Offline` catch for uncached desktop-only endpoints (eliminating WebKit offline `Load failed` errors on `open-in-app/apps`).
   - Completely bypasses cross-origin API traffic (`https://api.deepseek.com/*`).
   - Polished `dist/manifest.webmanifest` (`id: "./"`, `start_url: "./"`, `scope: "./"`, `display: "standalone"`, maskable + standard icons) and iOS PWA meta tags in `dist/index.html`.
2. **Shadow-DOM PWA Utility Widget ([`src/pwa-tools.ts`](../../src/pwa-tools.ts))**:
   - Unobtrusive floating bottom-right pill (`● OPFS` / `● OPFS · Offline`, keyboard toggle `Cmd/Ctrl+Shift+B`) isolated in Shadow DOM so it never interferes with upstream Harness styles.
   - **Import files / `.zip`** into `/dsh/workspace` (using `fflate`) and **Export `/dsh/workspace` as `dsh-workspace.zip`**, plus confirmed local storage reset.
3. **Opaque-Origin Sandboxed `run_js` ([`src/sandbox-eval.ts`](../../src/sandbox-eval.ts))**:
   - Executes untrusted JS inside a disposable Blob Web Worker hosted by a hidden `<iframe sandbox="allow-scripts">` (deliberately omitting `allow-same-origin`) with strict CSP (`default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:; connect-src 'none';`).
   - Hard timeout / `AbortSignal` preemption via `worker.terminate()`.
   - Exposed via `window.__DSH_BROWSER__.runSandboxedJs(code, { timeoutMs, signal })`.

---

## 2. Phase 2 Verification Results (`npm run test:phase2`)

| Check | Chromium (`1280×800`) | WebKit (`iPhone 13`) |
|---|---|---|
| Online cold boot (`/dsh/`) | `810 ms` | `814 ms` |
| `manifest.webmanifest` (`standalone`, `./`) | PASS | PASS |
| Service Worker active + raw `1f8b` gzip cached (`Content-Encoding: null`) | PASS | PASS |
| ZIP export (`504b0304`) + import round-trip + OPFS persist | PASS | PASS |
| `runSandboxedJs` normal eval + `origin === "null"` + console logs | PASS | PASS |
| `runSandboxedJs` infinite loop timeout preemption (`250 ms`) | PASS | PASS |
| `runSandboxedJs` isolation (OPFS, IndexedDB, `fetch` all blocked) | PASS | PASS |
| **True Offline Cold Launch** (server closed + offline mode) | **PASS (`709 ms`)** | **PASS (`708 ms`)** |
| Offline OPFS workspace hydration (`/dsh/workspace/offline-note.md`) | PASS | PASS |
| Uncaught page errors | `0` | `0` |

---

## 3. Next Phase (Phase 3 — Production Deployment)

- Create public GitHub repo `hrz6976/dsh`, deploy `dist/` to GitHub Pages (`gh-pages`), and verify **`https://hrz6976.github.io/dsh/`** live across Chromium & WebKit (iPhone 13) — including raw gzip header check, Service Worker offline reload, live DeepSeek account auth, and multi-tool OPFS durability.
