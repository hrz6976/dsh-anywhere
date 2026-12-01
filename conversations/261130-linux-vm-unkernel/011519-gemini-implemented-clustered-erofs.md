# Handoff Note — 011519 · gemini · implemented-clustered-erofs

## Inherited context

- Thread: `conversations/261130-linux-vm-unkernel/`
- Prior notes:
  - See `conversations/261130-linux-vm-unkernel/011343-gemini-researched-r2-erofs.md`
  - See `conversations/261130-linux-vm-unkernel/011508-gemini-refactored-opfs-storage.md`

## Work done this session

- [x] **Implemented workload-clustered two-layer EROFS (`v3-clustered`) in `scripts/build-alpine-erofs.ts`**:
  - Split the distro into `alpine-core.<hash>.erofs` (`12.73 MiB`, `LABEL=kwroot`, `prefetch = sizeBytes` for whole-file `GET 200` caching) and `python-extra.<hash>.erofs` (`77.54 MiB`, `LABEL=dshpython`, `prefetch = 0`).
  - Added streaming tar reordering (`clusterTarFile`) + `--sort=tar --nofrag-first=<N> --MZ --MZ-front=<mzblocks>`:
    - `core`: hoists 152 boot/CLI files (`dsh-fsd`, `bwrap`, `bash`, `musl`, `git`, `rg`, `jq`, `curl`, `zip`, `unzip`) to the front.
    - `python-extra`: hoists 7,430 files in strict locality buckets (`python3 + libpython + stdlib` → `numpy` → `pandas` → `openpyxl/docx/pptx/pypdf/lxml/PIL` → `matplotlib/seaborn` → `poppler-utils`) so runtime imports hit sequential `HttpBase` `4 MiB` `readAhead` windows without jumping to the end-of-image `packed_inode`.
- [x] **Extracted `src/worker/modules/python/index.ts` and decoupled network `chunkSize` (`2 MiB`) from EROFS cluster size (`128 KiB`)**:
  - Set `PYTHON_LAYER_CHUNK_SIZE = 2 * 1024 * 1024` on `python-extra`'s `HttpDiskSpec` while preserving `-C131072` zstd clusters.
  - Updated `MOUNT_PYTHON_LAYER_SNIPPET` to read the EROFS superblock UUID at byte offset `1072` (already in chunk 0) instead of reading a file outside the front metazone, keeping non-Python sessions at `<= 1` HTTP Range request total.
- [x] **Refactored Static Assets vs R2 distribution with content-hashed filenames & R2 Custom Domain support**:
  - Moved `alpine-core.<hash>.erofs` (`12.73 MiB < 25 MiB`) into `dist/vm/` (served free by Cloudflare Workers Static Assets, with `206` Range slicing on header probes in `src/edge/worker.js` and offline `Cache Storage` Range serving in `src/sw/sw.ts`).
  - Emitted `dist/vm/distro-manifest.json` (precached in `sw.js`) and `dist/distros/python-extra.<hash>.erofs` with `DSH_DISTROS_BASE` (`__DSH_DISTROS_BASE__`) support for zero-Worker-invocation R2 Custom Domains; updated `.github/workflows/ci.yml` to sync all files under `dist/distros/` with accurate MIME types.

## Current state

| File | Change |
| --- | --- |
| `src/worker/modules/python/index.ts` | New self-contained Python layer spec (`chunkSize: 2 MiB`, `MOUNT_PYTHON_LAYER_SNIPPET`) |
| `scripts/build-alpine-erofs.ts` | Upgraded to `v3-clustered` with `clusterTarFile` + `--sort=tar --nofrag-first` + `--MZ-front` |
| `scripts/pack-dist.ts` | Emits `dist/vm/alpine-core.<hash>.erofs`, `dist/vm/distro-manifest.json`, and `dist/distros/python-extra.<hash>.erofs` |
| `src/shared/protocol.ts` & `tsdown.config.ts` | Added `DistroManifest`, `DISTROS_BASE`, and `resolveDistrosUrl()` |
| `src/edge/worker.js`, `wrangler.toml`, `src/sw/sw.ts` | Added `/vm/*.erofs` Static Assets + SW `Cache Storage` `206` Range slicing and `/distros/*` MIME types |
| `.github/workflows/ci.yml` & `tests/cloudflare/worker.test.ts` | Syncs all `dist/distros/**` objects to R2 and verifies `/vm/*.erofs` + `/distros/*` Range/MIME behavior |

## Open tasks for the next agent

1. Land modular `src/worker/modules/{ffmpeg,office}/` + `src/worker/vm/{ephemeral-worker,guest-paths}.ts` and wire single-threaded `soffice.{cjs,wasm,data}`.
2. Run Vitest Range/bridge benchmarks and Playwright E2E suites.

## Key decisions

| Decision | Rationale |
| --- | --- |
| Handle `Range` probes on `/vm/*.erofs` in both `src/edge/worker.js` (`run_worker_first`) and `src/sw/sw.ts` | Cloudflare Workers Static Assets natively returns `200 OK` (whole file) instead of `206` on `Range` requests, which `unkernel`'s `HttpBase.open()` rejects; slicing `206` on the cold probe and serving whole `GET 200` + offline `206` from SW `Cache Storage` keeps R2 cost at zero and works offline. |
| Read EROFS superblock UUID (`offset 1072`) for `.layer-id` tracking | Avoids reading any data block outside chunk 0 during boot mount, guaranteeing `1` Range request on non-Python sessions. |

## Blockers

- (none)

## Suggested next step

Land the modular `ffmpeg` and `office` WASM sub-Worker modules (`src/worker/modules/{ffmpeg,office}/`) in the next atomic commit.
