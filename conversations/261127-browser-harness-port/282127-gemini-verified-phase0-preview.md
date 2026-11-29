# Handoff · Phase 0 Complete — Upstream Preview Built & Verified Across Chromium, WebKit (iPhone 13), and Firefox

## Summary

Built upstream `deepseek-harness` (`~/Documents/GitHub/deepseek-harness`, `master` @ `841f76d3c`, **`0.2.3-alpha.3`**) and ran `build:preview` end-to-end. Verified the packed WebWorker deployment across **Chromium, WebKit (iPhone 13 device profile), and Firefox**.

**Headline results:**
- All 3 engines boot **973 upstream Cordis modules** inside one Dedicated Worker in **0.77s–1.22s**, reach interactive UI in **2.22s–2.76s**, pass the mock turn round-trip, and pass **nested module Worker**, **transferable `ReadableStream`**, and **OPFS `createSyncAccessHandle()`** probes.
- Caught and fixed a **critical upstream Safari/WebKit & Firefox bug** that broke all 50+ tool registrations on non-V8 engines (detailed below).

---

## 1. Packed Image & Bundle Metrics (`0.2.3-alpha.3` Unmodified `web` Profile)

| Metric | Value |
|---|---|
| `vfs-image.tar.gz` (compressed) | **14.90 MB** (`15M` on disk) |
| Uncompressed tar in `MemoryVfs` | **53.39 MB** (`6,286` files across `469` packages / `356` workspace) |
| Lazy page-chunk archives | `64` archives (**4.68 MB** compressed total) |
| `worker-*.js` (minified Worker bundle) | **305 KB** |
| `bootstrap-*.js` (page connector) | **22 KB** |
| Full `apps/web/dist` (incl. maps/lazy) | **25 MB** |
| Chromium JS heap after boot + turn | **63.1 MB** used / **84.1 MB** total |

**Largest packages in the base image (easy trim targets for a slimmer mobile PWA in Phase 1):**
- `zod` (`4.02 MB`, 592 files), `dsh-experimental-client-ui-forge` (`2.97 MB`), `dsh-client-ui-settings-account` (`2.60 MB`), `undici` (`2.07 MB`), `dsh-client-ui-primitives` (`1.90 MB`), `dsh-cordis-host-runner` (`1.42 MB`), `dsh-experimental-inspector` (`1.35 MB`), `dsh-cua-macos` (`1.03 MB`).
- Excluding desktop/optional bundles (`dsh-cua-macos`, `forge`, `inspector`, etc.) via a browser-scoped `packVfsImage()` roster will meaningfully cut RAM and download size for iOS.

---

## 2. Critical Cross-Browser Bug Found & Patched (Worth Upstreaming)

On the first WebKit iPhone 13 run, **every tool registration failed** (`57` console errors + `7` preset warnings: `unsupported JSON schema: parameters must be an object of value schemas`).

- **Root cause**: Three files hardcoded V8's single-line native function stringification:
  ```ts
  Function.prototype.toString.call(constructor) === `function ${name}() { [native code] }`
  ```
  JavaScriptCore (Safari/iOS WebKit) and SpiderMonkey (Firefox) format native constructors across multiple lines (`"function Object() {\n    [native code]\n}"`), causing `hasIntrinsicConstructor()` to return `false` for every plain object.
- **Upstream idiom**: `packages/util/values/src/index.ts:25` already fixed this via:
  ```ts
  Function.prototype.toString.call(constructor) === Function.prototype.toString.call(name === 'Array' ? Array : Object)
  ```
- **Patched locally in `~/Documents/GitHub/deepseek-harness`** (ready to submit as an upstream PR):
  1. `packages/core/tools/src/json-schema.ts:98`
  2. `packages/extensions/cordis-host-runner/src/guard.ts:52`
  3. `packages/ptc-runtime/ptc-runtime-node/src/json-wire.ts:90`

---

## 3. Three-Engine Verification Matrix (Post-Patch)

Verified with Playwright (`verify-p0.mjs`) against `preview.html?preview-fixture=vfs-example` in persistent browser contexts:

| Engine | Worker Tree Active | First Interactive UI | `nestedWorker` | `transferableStream` | `opfsSync` | Mock Turn | Page Errors | Tool/Plugin Warnings |
|---|---:|---:|:---:|:---:|:---:|:---:|---:|---:|
| **Chromium** (`1280×800`) | **780 ms** | **2,223 ms** | `true` | `true` | `true` | PASSED | `0` | `0` |
| **WebKit (iPhone 13)** | **767 ms** | **2,756 ms** | `true` | `true` | `true` | PASSED | `0` | `0` |
| **Firefox** (`1280×800`) | **1,218 ms** | **2,530 ms** | `true` | `true` | `true` | PASSED | `0` | `0` |

- **Notes**:
  - The only 404 observed was `/open-in-app/apps` (the desktop-only `dsh-host-open-in-app` probe, handled gracefully).
  - **OPFS in WebKit Private Browsing**: In Playwright's non-persistent (ephemeral) WebKit context, `createSyncAccessHandle()` threw `UnknownError: The operation failed for an unknown transient reason`. In a persistent WebKit context it returned `{ ok: true }`. **Design takeaway for Phase 1**: Our OPFS persistence sink must detect OPFS unavailability (e.g., Private Browsing) and gracefully fall back to IndexedDB or ephemeral mode with a non-blocking banner.
  - **Environment note**: `~/.npmrc` was updated to `registry=https://registry.npmjs.org/` (overriding root-owned `/opt/homebrew/etc/npmrc`), and `pnpm install` excluded `@deepseek-ai/dsh-subagent-codex` (optional 115 MB binary not in the `web` profile).

---

## 4. Remaining P0 Checks & Readiness for Phase 1

- **Still to run with user's device / API key**:
  - Open `apps/web/dist/preview.html` on a **real iPhone** (LAN/HTTPS) to verify real-device Safari memory stability and Home Screen install.
  - Test a **live DeepSeek API key** turn (file edit + shell + `web_search` + `web_fetch` with `fetchProvider: deepseek-fetch-api` + subagent); `~/.dsh/.credentials.yaml` only holds a DeepSeek Account OAuth grant, not a raw API key.
- **Ready for Phase 1**:
  1. Cleanly scaffold `dsh-browser` (`browser` branch) on top of upstream `webworker-runtime`, `webworker-packer`, and `dsh-web-frontend` (with the 3-line WebKit fix + browser `homePatch`: `compression: 'none'` and `web.fetchProvider: 'deepseek-fetch-api'`).
  2. Implement `OpfsVfsMirror` (`VfsMutationSink` + pre-boot `hydrate(vfs, root)` + `modes.json` sidecar + Private Browsing fallback) and bypass `chooseWorkerHostSource()` in default PWA mode.
  3. Optionally trim non-browser optional bundles (`dsh-cua-macos`, `forge`, `inspector`, etc.) from the packed image.
