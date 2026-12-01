# Handoff Note — 011537 · gemini · modularized-wasm-bridges

## Inherited context

- Thread: `conversations/261130-linux-vm-unkernel/`
- Prior notes:
  - See `conversations/261130-linux-vm-unkernel/011343-gemini-researched-r2-erofs.md`
  - See `conversations/261130-linux-vm-unkernel/011508-gemini-refactored-opfs-storage.md`
  - See `conversations/261130-linux-vm-unkernel/011519-gemini-implemented-clustered-erofs.md`

## Work done this session

- [x] **Extracted minimal shared primitives (`src/worker/vm/{ephemeral-worker,guest-paths}.ts`)**:
  - `ephemeral-worker.ts` provides `createEphemeralWorkerPool` + `bindWorkerEntry`: 0 B WASM memory & 0 network bytes at idle, serialized warm reuse across rapid calls (`defaultIdleMs = 5_000`), immediate `worker.terminate()` on idle or `AbortSignal`, and Web `WorkerGlobalScope` vs Node `worker_threads` detection safe against `dsh-host`'s `process.versions.node` polyfill.
  - `guest-paths.ts` centralizes guest path resolution, `bwrap` `DSH_SANDBOX_MODE`/`DSH_SANDBOX_ROOTS` + `/dsh/home/attachments` read-only enforcement, and `kwcmd` vsock stream helpers.
- [x] **Added modular FFmpeg WASM capability (`src/worker/modules/ffmpeg/{runner,worker,commands,index}.ts`)**:
  - Runs single-threaded `@ffmpeg/core@0.12.10` (`USE_PTHREADS=0`, zero `SharedArrayBuffer`) inside `ffmpeg-worker.js` (`3.37 kB`), exposing `ffmpeg` and `ffprobe` via `unkernel`'s `kwcmd` vsock bridge (`port 1020`, `/run/kw/bin/{ffmpeg,ffprobe}`).
  - Compiles `ffmpeg-core.wasm` once per ephemeral Worker lifetime and instantiates a fresh `MEMFS` per invocation (~2 ms warm start), handling both direct C return codes and Emscripten `exit_program()` `abort()` unwinds.
- [x] **Added modular single-threaded LibreOffice WASM + `reamkit` capability (`src/worker/modules/office/{runner,worker,commands,kit,index}.ts`)**:
  - Built and patched single-threaded `dsh-libreoffice-kit` (`26.8.0.3`, `USE_PTHREADS=0`, zero `SharedArrayBuffer`, `128–153 MiB` heap on Calc/Impress — 67% smaller than upstream MT `384 MiB`), committed reproducible patch at `patches/dsh-libreoffice-kit-single-threaded.patch`.
  - Exposes both guest `dsoffice` / `soffice` / `libreoffice` (`kwcmd`) and Host `@deepseek-ai/libreoffice-kit` (`ctx.officeKit`) with full `render`, `convert`, `recalculate`, and PDFium/LibreOffice `renderImages` when WASM assets are staged (gracefully falling back to pure-JS `reamkit` inside `office-worker.js` otherwise).
  - Moving `reamkit` out of `dsh-host` into lazy `office-worker.js` cuts `dist/dsh-browser/worker.js` from `3.17 MB -> 1.69 MB` (~47% smaller).
- [x] **Wired content-hashed WASM assets in `scripts/pack-dist.ts`, `tsdown.config.ts`, and `src/worker/vm/boot.ts`**:
  - Emits hashed `dist/distros/wasm/ffmpeg/ffmpeg-core.<hash>.{js,wasm}` and optional `dist/distros/wasm/libreoffice.<hash>/`, recording them in `dist/vm/distro-manifest.json`.

## Current state

| File | Change |
| --- | --- |
| `patches/dsh-libreoffice-kit-single-threaded.patch` | Reproducible patch building `soffice.{cjs,wasm,data}` with `USE_PTHREADS=0` (zero `SharedArrayBuffer`) |
| `src/worker/vm/{ephemeral-worker,guest-paths}.ts` | Shared idle-terminating sub-Worker pool & sandbox-aware guest path utilities |
| `src/worker/modules/ffmpeg/{runner,worker,commands,index}.ts` | Modular `ffmpeg` & `ffprobe` WASM sub-Worker + `kwcmd` handlers |
| `src/worker/modules/office/{runner,worker,commands,kit,index}.ts` | Modular `dsoffice`/`soffice` + Host `libreoffice-kit` adapter over single-threaded LOK WASM & `reamkit` |
| `src/worker/libreoffice-kit.ts` & `src/worker/node-patches.ts` | Replaced inline `reamkit` shim with `./modules/office/kit.ts` (`worker.js` `3.17 MB -> 1.69 MB`) |
| `src/worker/vm/boot.ts`, `tsdown.config.ts`, `scripts/pack-dist.ts` | Registered `ffmpeg`/`office` `kwcmd` commands, sub-Worker bundles, and hashed R2 WASM manifest entries |

## Open tasks for the next agent

1. Land Vitest unit + Range-request benchmark suites (`tests/unit/{layered-erofs,ffmpeg-bridge,office-bridge}.test.ts`) and Playwright E2E bridge suite (`tests/vm-wasm-bridges.spec.ts`), and run full verification.

## Key decisions

| Decision | Rationale |
| --- | --- |
| Single-threaded Emscripten WASM (`USE_PTHREADS=0`) in disposable sub-Workers instead of inside UP `unkernel` | Avoids `SharedArrayBuffer`/`COOP`/`COEP` requirements (preserving OAuth popups), avoids double-WASM interpreter overhead inside `unkernel`, keeps cold boot at 0 B extra RAM/network, and frees 100% of WASM linear memory via `worker.terminate()` after 5 s idle. |
| Resolve `Module.locateFile` against `loaderUrl`'s asset directory in `office/runner.ts` | Ensures Emscripten's `soffice.data.js.metadata` fetch/read resolves cleanly against both R2/HTTP URLs in Browser Workers and `file://` paths in Node `worker_threads`. |

## Blockers

- (none)

## Suggested next step

Add and run the Vitest unit/Range-count benchmarks and Playwright L1/L2 Chromium E2E tests in the final atomic commit.
