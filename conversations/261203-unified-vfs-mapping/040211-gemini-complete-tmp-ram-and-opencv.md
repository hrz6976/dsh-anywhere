# Handoff Note: RAM-Only `/tmp` + Lazy Headless OpenCV (`prebuilds/opencv.tar.gz`)

- **Date**: 2026-12-04 02:11 (+08:00)
- **Author**: Gemini
- **Status**: Complete, verified, committed & pushed to `origin/main`
- **Previous note**: [032332-gemini-complete-vfs-mapping.md](032332-gemini-complete-vfs-mapping.md)

## Summary of Changes

### 1. RAM-Only `/tmp` over 9p (Fixes CI `both Python venv modes` OPFS Churn)
- **`src/worker/opfs-vfs.ts`**:
  - Kept `/tmp` (`HOST_TMP`) mounted at `/tmp` over 9p (preserving 1:1 host↔VM path consistency), while making every file under `/tmp` RAM-only (`ephemeral: true` on `FileNode`).
  - `prepare()` skips OPFS `materialize()` when the resolved path is under `HOST_TMP`.
  - `openFileSync()`, `contentChanged()`, `release()`, and `rmSync()` never enqueue ephemeral nodes in `changed` or `garbage`.
  - `publish()` still bumps `hostRevision` and notifies listeners (so `dropCaches()` and watchers work across host↔VM), but skips `this.revision++` and `this.schedule()` for `HOST_TMP`.
  - `snapshot()` excludes `HOST_TMP` nodes so `/tmp` is never serialized into `meta-a.json`/`meta-b.json`.
  - `write()` and `resize()` use geometric buffer growth (`Math.max(size, buffer.length * 2)`) for amortized $O(n)$ RAM writes; `materialize()` flushes `node.buffered.subarray(0, node.size)`.
- **`tests/unit/opfs-vfs.test.ts`**: Added assertion verifying `/tmp` writes create zero OPFS blobs (`device.blobs.files.size === 3` after writing to `/root/.dsh`, `/root`, `/workspaces`, and `/tmp`).

### 2. Separate Lazy Headless OpenCV Package (`prebuilds/opencv.tar.gz`)
- **`scripts/pack-opencv.ts`** & **`package.json`** (`npm run prebuilds:opencv`):
  - Cross-compiles headless OpenCV `4.13.0` natively on macOS/Linux via `zig cc`/`zig c++ -target aarch64-linux-musl` + `cmake` + `ninja` (no Docker required).
  - Builds 11 core modules (`core`, `imgproc`, `imgcodecs`, `calib3d`, `features2d`, `flann`, `ml`, `objdetect`, `photo`, `stitching`, `video`, `python3`) with GUI/video backends disabled (`QT`, `GTK`, `FFMPEG`, `GSTREAMER`, `VTK`, `OPENCL`, etc.).
  - Links OpenCV modules statically into a stripped `cv2.cpython-314-aarch64-linux-musl.so` (11.98 MiB uncompressed) and dynamically only against libraries already present in `alpine-core` + `prebuilds/python.tar.gz` (`libpython3.14`, `libz`, `libjpeg`, `libpng16`, `libtiff`, `libwebp`, plus bundled static `libopenjp2`).
  - Strips `-Wl,--exclude-libs*` in the `zig-cc.sh`/`zig-cxx.sh` wrapper (unsupported by Zig LLD) and rewrites `cv2/config.py` and `cv2/config-3.14.py` to use `LOADER_DIR` so the package is fully relocatable.
  - Produces **`prebuilds/opencv.tar.gz` (4.68 MiB compressed)** with `opencv_python_headless-4.13.0.dist-info`.
- **`src/shared/protocol.ts`**: Added shared `OPENCV_VERSION = '4.13.0'`.
- **`src/worker/vm/package-install.ts`**:
  - When `packages.opencv` is present, `packageLaunchers()` seeds `/run/dsh-tools/site/cv2/__init__.py` and `opencv_python_headless-4.13.0.dist-info/METADATA`.
  - On first `import cv2` (or `from cv2 import ...`), the shim invokes `/run/kw/bin/dsh-prepare python-packages` (for NumPy) and `/run/kw/bin/dsh-prepare opencv`, adds `/run/dsh-tools/opencv/usr/lib/python3.14/site-packages` to `sys.path[0]`, replaces `sys.modules['cv2']` with the native `cv2` package, and keeps `importlib.metadata.version('opencv-python-headless')` and `dsh-get opencv` working.
- **`scripts/pack-dist.ts`**: Calls `ensureOpencvPrebuild(PROJECT_ROOT)`, publishes `opencv.<hash>.tar.gz` to `dist/` / R2 `.assetsignore`, and merges `opencv` into `index.<hash>.json`.
- **`scripts/link-dist-assets.mjs`** & **`.github/workflows/ci.yml`**:
  - Updated `link-dist-assets.mjs` to read the merged `dist/<manifest.index>` so `connectors` and `opencv` are re-linked from `prebuilds/` in CI jobs.
  - Excluded `!dist/connectors.*.tar.gz` and `!dist/opencv.*.tar.gz` from the CI `dist` artifact upload (re-linked from git `prebuilds/` on each job).
- **`tests/unit/opencv.test.ts`**: Verifies `dsh-get --list`, lazy download of `python` + `python-packages` + `opencv` on first `import cv2` inside `bwrap`, `cv2.cvtColor`/`GaussianBlur`/`Canny`, `.png`/`.jpg`/`.webp`/`.tif` `imencode`/`imdecode` round-trips, `importlib.metadata.version('opencv-python-headless')`, cached second import with zero extra requests, and `dsh-get opencv`.
- **`README.md`**: Documented RAM-only `/tmp` and on-demand headless OpenCV (`cv2`).

## Verification
- `npm run prebuilds:check`: passed
- `npm run typecheck`: passed
- `npm run build`: passed (`dist/` built with `opencv.cd6b09c3de65633b.tar.gz`)
- `node scripts/link-dist-assets.mjs`: verified re-linking `connectors` and `opencv`
- `npm run test:unit`: **10/10 files, 42/42 tests passed** (including `tests/unit/opfs-vfs.test.ts` and `tests/unit/opencv.test.ts`)
- `npm run test:cloudflare`: **2/2 files, 6/6 tests passed**
- Chrome Playwright E2E (`--project=chrome --workers=1`):
  - `tests/vm-boot.spec.ts` + `tests/vm-runtime.spec.ts`: **4/4 passed** (1.3m)
  - `tests/e2e.spec.ts` (`both Python venv modes` + `guest writes and symlinks survive reload`): **2/2 passed** (3.8m)
