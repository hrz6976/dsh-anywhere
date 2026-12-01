# Handoff Note — 011614 · gemini · verified-erofs-and-wasm-suites

## Inherited context

- Thread: `conversations/261130-linux-vm-unkernel/`
- Prior notes:
  - See `conversations/261130-linux-vm-unkernel/011343-gemini-researched-r2-erofs.md`
  - See `conversations/261130-linux-vm-unkernel/011508-gemini-refactored-opfs-storage.md`
  - See `conversations/261130-linux-vm-unkernel/011519-gemini-implemented-clustered-erofs.md`
  - See `conversations/261130-linux-vm-unkernel/011537-gemini-modularized-wasm-bridges.md`
  - See `conversations/261130-linux-vm-unkernel/011551-gemini-refactored-libreoffice-submodule.md`
  - See `conversations/261130-linux-vm-unkernel/011604-gemini-refactored-vendor-patches.md`

## Work done this session

- [x] **Added Vitest Range-request & WASM bridge suites (`vitest.config.ts`, `tests/unit/{layered-erofs,ffmpeg-bridge,office-bridge}.test.ts`) + CI integration**:
  - `layered-erofs.test.ts`: verifies `alpine-core.<hash>.erofs` `< 15 MiB`, non-Python coding-agent sessions (`dsh-fsd`, `git`, `rg`, `jq`, `curl`, `zip`, `unzip` inside `bwrap`) make only `2` Range requests (`4.00 MiB` — chunk 0 + end of the `5.73 MiB` `--MZ-front` metazone, `0` data blocks), stdlib Python makes `8` Range requests, and full `numpy + pandas + openpyxl + docx` (`65.54 MiB`) converges to `27` Range requests (~10x fewer than 256 KiB unclustered chunks).
  - `ffmpeg-bridge.test.ts`: verifies H.264+AAC synthesis inside `bwrap`, `ffprobe` JSON exit `0`, pattern output `frames/f_%02d.png`, lossless binary `pipe:0`/`pipe:1`, `EROFS` sandbox protection, idle Worker termination, and `AbortSignal` mid-encode cancellation.
  - `office-bridge.test.ts`: verifies `dsoffice` / `soffice --headless`, `reamkit` fallback discovery, `EROFS` attachment protection, idle Worker termination, and **live single-threaded LibreOffice WASM `recalculate` (`=SUM(12,30)` -> `42`) + `renderImages` (`page-0001.png` + `manifest.json`)** without `SharedArrayBuffer`.
- [x] **Added Layer 1/2 Chromium E2E bridge test (`tests/vm-wasm-bridges.spec.ts`)**:
  - Verifies `window.crossOriginIsolated === false`, lazy loading of Python/FFmpeg/Office on cold boot, and end-to-end `ffmpeg`/`ffprobe` + `dsoffice convert` + `dsoffice recalculate` inside Chromium.
- [x] **Fixed `overlayfs` `workdir` unclean reload recovery & rapid reload OPFS lock race**:
  - `src/worker/modules/python/index.ts`: always resets `/data/dsh-usr/work` before `mount -t overlay` (preserving `/data/dsh-usr/upper` when `.layer-id` matches, wiping both when `python-extra.<hash>.erofs` upgrades) so `page.reload()` never fails `ovl_workdir_ok` after an unclean VM shutdown.
  - `src/worker/vm/boot.ts`: added short `DiskInUseError` backoff (`50..500 ms`, max `1.15 s`) in `bootOnce()` so rapid `page.reload()` never races Chromium's async `FileSystemSyncAccessHandle` teardown.
- [x] **Full validation passed**:
  - `npm run typecheck` (pass)
  - `npm run test:cloudflare` (`10/10` pass)
  - `npm run test:unit` (`6/6` pass)
  - `npx playwright test tests/vm-{boot,fsd,node-fs,runtime,acceptance,wasm-bridges}.spec.ts --project chrome` (`6/6` pass)
  - `npx playwright test tests/e2e.spec.ts --project chrome --grep-invert @network` (`19/19` pass)

## Current state

| File | Change |
| --- | --- |
| `vitest.config.ts`, `package.json`, `.github/workflows/ci.yml` | Added `npm run test:unit` Vitest Node runner & CI step |
| `tests/unit/{layered-erofs,ffmpeg-bridge,office-bridge}.test.ts` | Range-request benchmarks + FFmpeg & single-threaded LibreOffice WASM unit/VM suites |
| `tests/vm-wasm-bridges.spec.ts` | Chromium E2E verifying `crossOriginIsolated === false`, lazy assets, and WASM bridges |
| `src/worker/modules/python/index.ts` & `src/worker/vm/boot.ts` | Clean `overlayfs` `workdir` reset on reload + short `DiskInUseError` reload backoff |

## Open tasks for the next agent

- Optional production infrastructure setup: bind an R2 Custom Domain (e.g. `distros.dsh.1919114.xyz`) to `dsh-browser-distros` with `Range`/`Content-Range`/`ETag` CORS headers and set `DSH_DISTROS_BASE` in CI to enable zero-Worker-invocation CDN Range caching; optionally add a CI build/cache step for `vendor/dsh-libreoffice-kit` WASM prebuilds if full `recalculate`/`renderImages` is desired in automated deploys (currently falls back automatically to `reamkit` if `libreoffice-wasm` is absent).

## Key decisions

| Decision | Rationale |
| --- | --- |
| Always reset `/data/dsh-usr/work` before mounting `/usr` `overlayfs` while preserving `/data/dsh-usr/upper` across matching `.layer-id` boots | Linux `overlayfs` (`ovl_workdir_ok`) rejects a dirty `workdir` left behind by an unclean tab reload/close; wiping `work` while keeping `upper` preserves guest `apk`/`pip` installs and guarantees clean reload mounts. |

## Blockers

- (none)

## Suggested next step

All requested OPFS-only cleanups, clustered two-layer EROFS + R2 optimizations, modular single-threaded FFmpeg/LibreOffice WASM bridges, and unit/E2E suites are complete and verified on `main`.
