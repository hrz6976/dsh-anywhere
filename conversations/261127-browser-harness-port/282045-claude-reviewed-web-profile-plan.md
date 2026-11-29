# Handoff · Review of the `dsh --web` Browser PWA Port Plan

## Summary

Independent review of [272312-gemini-audited-web-profile.md](272312-gemini-audited-web-profile.md) against the installed DeepSeek Harness **0.2.2-rc.5** and npm. **Key finding:** upstream already publishes a browser-Worker host for the whole harness that the plan does not mention:

- `@deepseek-ai/dsh-experimental-webworker-runtime` (npm, rc.2–rc.5): boots the **unchanged** `web` profile inside one Dedicated Worker. Node-compatibility module proxies over an in-memory VFS, pack-time lowering that carries AsyncLocalStorage across `await`, a CommonJS-wrapper module loader, a postMessage HTTP tunnel serving the real `dsh-host-webserver`, and `node:child_process.spawn` implemented as child-Worker coreutils shell processes. Exports `./worker`, `./client` and a library root (`createWorkerHost`, `MemoryVfs`, `MODULE_PROXIES`, …).
- `@deepseek-ai/dsh-experimental-webworker-packer` (npm): packs a profile into the gzip tar VFS image, lazy page-chunk archives and `home/`/`workspace/` overlays. The CLI needs a full built upstream checkout; the library API (`packVfsImage`, `packVfsOverlay`) works from npm.
- Wiring evidence: `dsh-web-frontend/package.json` devDependencies, plus `dsh-web-frontend/src/preview.ts`, which calls `chooseWorkerHostSource` and `connectWorkerHost(new DshWorker(...))`. Upstream acceptance test: `apps/web/tests/preview-boot.e2e.ts`. `preview.html` is excluded from the published `files`, and neither package is in `app.asar` or `app.asar.unpacked`. The reference checkout (`99f6f02`, 2026-08-17) predates them.

`app.asar.unpacked` was rechecked. It holds only native packages (node-pty, libreoffice-kit, koffi, sherpa-onnx, `dsh-experimental-cua-macos`, `node-addon-system`), so Gemini's statement about it holds.

Project framing from the user: **this is a fully refactored project.** The extension code currently in this repo and branch is reference material only, not code to port.

## Corrections to Gemini's Plan

1. **Most of Buckets 2–4 are already solved upstream, or unnecessary.** This covers the `dsh-agent-browser` fork (ALS), `dsh-typert-loader-browser`, the host-webserver/`__DSH_TRANSPORT__` rewiring, the ZenFS shim, and the 8+ IDB/OPFS replacement plugins. Upstream `*-local`/`*-json`/JSONL plugins run unchanged on the Worker VFS; JSONL already runs with `compression: 'none'`.
2. **`dsh-web*` must not be dropped.** `dsh-web`, `dsh-tool-web`, `dsh-web-search-deepseek` and `dsh-web-deepseek-api` have no direct Node imports. `dsh-web-deepseek-api` calls the DeepSeek Search/Fetch API at `https://api.deepseek.com/v1/tools`. Its CORS preflight was checked on 2026-11-28: `200`, origin echoed, `authorization,content-type` allowed. So `web_fetch` needs no proxy or extension.
3. **The storage strategy contradicts itself.** One part chooses a ZenFS global shim, another says no polyfills, a third lists bespoke plugins. Use one layer: a durable sink beneath `MemoryVfs` (below).
4. **`run_js` via `new Function` in a same-origin Blob Worker leaks credentials.** It can read IDB/OPFS, including API keys, and `fetch` them out. Host eval Workers from a `sandbox="allow-scripts"` (opaque-origin) iframe and restrict `connect-src`. Upstream PTC is unavailable in the Worker, so keep `run_js` a separate plugin.
5. **Keep sandbox and approval rows.** The Worker already enforces `read-only`/`workspace-write` grants on every shell VFS request through a logical `landlock-run`. Removing those rows is extra work for no gain.
6. **Hygiene.**
   - The plan has duplicate decision numbers (3, 4).
   - Phase 0 "create branch/worktree" already exists, but it contains the old extension (Cordis 4.0.1). Start the refactor from a clean tree.
   - Decision 7 (revision/rollback from `src/kernel`) is a design reference only.
   - Per-package "0 Node imports" checks are not closure-accurate. The packer's reachability sweep is the authoritative audit.

## Real Remaining Work

1. **Persistence (main gap).** The Worker VFS is memory-only, and config edits last only for the Worker lifetime. The runtime is designed for an add-on here:
   - `VfsMutationSink { record, flush }` receives post-commit `write`/`mkdir`/`remove`/`chmod` mutations. `write` carries `appendedFrom` for append deltas.
   - `MemoryVfs.subscribe()` also exists.
   - Overlays (tar, `home/` + `workspace/` only) are the hydration path at boot.
   - Plan: an OPFS mirror (`createSyncAccessHandle` in the Worker) fed by the sink, hydrated as an overlay at boot, flushed on `visibilitychange`/`pagehide`, with `navigator.storage.persist()`.
   - Catch: `WorkerHostOptions` has no `sink` option, and `./worker` self-starts. Either assemble a custom worker from `lib/index.js` + `MODULE_PROXIES`, or (preferred) upstream a `sink` option.
2. **Packing outside the monorepo.** Either update `ref_repos/deepseek-harness` to the `0.2.2-rc.5` tag and run `apps/web`'s `build:preview`, or call `packVfsImage` against the `app.asar` package tree.
3. **iOS budget.** The full base image is inflated in memory. Measure image size, cold boot time and Worker memory on a real iPhone first; this is the most likely iOS blocker.
4. **Session query.** `node:sqlite` is a Worker stub. Check which backend the preview profile uses before building `dsh-session-query-idb`.
5. **Browser-only plugins:**
   - sandboxed `run_js`
   - ZIP import/export of `workspace/`
   - optional File System Access source on desktop Chromium (the upstream chooser reserves "WebFS")
   - later, the companion
6. **Pinning.** These are experimental rc packages, and the image is coupled to the runtime through `LOWERING_VERSION`. Pin exact versions and upstream fixes rather than fork.

## Revised Phases

- **P0, reproduce the upstream preview:**
  - Pack the rc.5 image and build a preview shell (mirroring `preview.ts`).
  - Run in Chromium, WebKit and a real iPhone with a live DeepSeek key.
  - Exit criteria: one turn completes a file edit, a shell command and `web_search`/`web_fetch`. Also record image size, boot time and memory.
  - Fallback if iPhone memory fails: a slimmer hand-composed profile, closer to Gemini's approach.
- **P1, persistence:** OPFS mirror via `VfsMutationSink`, overlay hydration, `persist()`.
- **P2, PWA shell:** Service Worker caching the image and lazy archives, the manifest and icons from `dsh-web-frontend/dist`, resume on `visibilitychange`.
- **P3, browser plugins:** sandboxed `run_js`, ZIP import/export, WebFS source, companion.

Dropped or deferred from Gemini's plan: ZenFS, `just-bash` (revisit only if loops/functions are needed, as an extra `child_process` program), `dsh-agent-browser`, `dsh-typert-loader-browser`, the IDB/OPFS replacement plugins, removing sandbox/permission rows, and the extension-based `web_fetch`.

## State and Artifacts

- Review only. No implementation, image pack or browser run was performed. No repo code changed; only this note was added.
- Full review: `~/.gemini/antigravity-cli/brain/dca8cab9-b5a4-4163-948d-c4bb2132c4ee/plan-review.md`.
- Extracted `app.asar`: `…/dca8cab9-…/scratch/app/dsh/node_modules/@deepseek-ai/`.
- Unpacked npm tarballs of both experimental packages, with READMEs and typings: `…/dca8cab9-…/scratch/npm/`.
- Open decision for the user: proceed with P0 (reproduce the upstream preview), or keep Gemini's hand-composed approach.
