# Handoff Note — 011053 · gemini · built-alpine-erofs

## Inherited context

- Thread: `conversations/261130-linux-vm-unkernel/` (continuing from `011019-gemini-implemented-linux-runtime.md`, commit `0f9a8dc`).
- Prior commits on `main` (local, unpushed):
  - `72f2440`: `chore(linux): add unkernel submodule, gate prod deploy, and archive design reviews`
  - `8a2f472`: `feat(vm): add Layer 0.1 unkernel UP boot, Range serving, SW bypass, and OPFS persistence E2E`
  - `978b464`: `feat(vm): add Layer 0.2 static C dsh-fsd daemon, vsock fs-client, and Playwright benchmarks`
  - `f4fa73c`: `feat(vm): add Layer 0.3a routed node:fs/promises bridge, libreoffice-kit routing, and sync-call logger`
  - `0f9a8dc`: `feat(vm): add Layer 0.3b @dsh-browser/linux-runtime Cordis plugin (fs, subprocess, sandbox)`

## Work done this session (Layer 0.4 — Pre-baked Alpine EROFS Image + Full `bwrap` Confinement)

- [x] Added `scripts/build-alpine-erofs.ts` — reproducible, zero-Docker, cross-platform builder for `dsh-browser`'s pre-baked Alpine 3.24 `.erofs` image:
  - Compiles `unkernel`'s pinned, patched `erofs-utils 1.9.4` (with `zstd 1.5.7` + `lz4 1.10.0` + `unkernel`'s `--MZ-front` patch) natively for the host OS (`darwin` native / `linux` static musl) via `zig cc` and caches binaries in `node_modules/.cache/dsh-vm/erofs-tools/`.
  - Boots stock `alpine.erofs` inside `unkernel/node` (`directBackend()`), installs `/usr/local/bin/dsh-fsd` (98.4 KiB static aarch64 musl), 22 Alpine APK packages (`bash`, `ca-certificates`, `curl`, `git`, `jq`, `poppler-utils`, `ripgrep`, `bubblewrap`, `unzip`, `zip`, `python3`, `py3-pip`, `py3-requests`, `py3-lxml`, `py3-pillow`, `py3-openpyxl`, `py3-pypdf`, `py3-xlsxwriter`, `py3-numpy`, `py3-matplotlib`, `py3-pandas`), removes PEP 668 `EXTERNALLY-MANAGED` so `pip install` works inside the VM sandbox, and installs 11 pure-Python packages (`python-docx`, `python-pptx`, `seaborn`, `tabulate`, `markdown`, `toml`, `json5`, `python-dotenv`, `xmltodict`, `qrcode`, `pyjwt`).
  - Mounts a clean read-only overlay of ONLY `upper:stock-alpine` (excluding `/kw/layer`), streams `tar -cf - --numeric-owner` out via vsock, packs natively on host with `mkfs.erofs --tar=f -zzstd,level=15 -C131072 -Efragments --MZ --MZ-front=<N> -L kwroot`, verifies with `fsck.erofs`, stamps the 128-byte `KWDISTRO` header (exact metadata-zone prefetch + lazy HTTP `Range` streaming for the remaining 76.89 MiB), and boot-verifies `dsh-fsd` + `bwrap` inside `unkernel/node` before atomic cache publish (`node_modules/.cache/dsh-vm/images/alpine-3.24-dsh-<hash>.erofs`).
- [x] Wired `ensureCustomAlpineErofs()` into `scripts/pack-dist.ts` (`dist/distros/alpine.erofs`) and removed `dist/vm/dsh-fsd` emission since `/usr/local/bin/dsh-fsd` is baked directly into the distro image.
- [x] Simplified `src/worker/vm/boot.ts` and `src/worker/vm/fs-client.ts`: deleted `ensureGuestFsd()` runtime download/install dance and pointed `GuestFsClient.spawn()` directly at `/usr/local/bin/dsh-fsd`.
- [x] Added `node_modules/.cache/dsh-vm` caching to `.github/workflows/ci.yml`.
- [x] Expanded `runVmRuntimeProbe()` (`src/worker/main.ts`) and `tests/vm-runtime.spec.ts` to execute real `bwrap` confinement via `ctx.sandbox.confine` + `ctx.subprocess.spawn` (verifying writable `workspaceRoot`, read-only `/etc`, read-only `/dsh/home/attachments`) and verify all pre-baked CLI & Python office/data tools.

## Verification results

- `npx tsx scripts/build-alpine-erofs.ts`: **PASS** — built `alpine-3.24-dsh-cacc5447ca88.erofs` (76.89 MiB, zstd level 15, `--MZ-front`, `fsck.erofs` clean, boot-verified).
- `npm run typecheck && npm run build`: **PASS** (`cached=true` copy in milliseconds).
- `npx playwright test tests/vm-boot.spec.ts tests/vm-fsd.spec.ts tests/vm-node-fs.spec.ts tests/vm-runtime.spec.ts --workers=2`: **8 passed (1.2m)** across both **Chrome** and **WebKit iPhone 13** (0 skips):
  - `dsh-fsd` spawn latency dropped to **716 ms (Chrome)** / **689 ms (WebKit)** with **152 KiB RSS**; idle `list` 1/100 = **0.5/7.7 ms (Chrome)** and **1/10 ms (WebKit)**.
  - Full `bwrap` confinement (`enforcement: 'full'`, workspace writable, `/etc` and `/dsh/home/attachments` read-only with `Read-only file system`) + all pre-baked CLI/Python tools (`bash`, `git`, `rg`, `jq`, `curl`, `zip`, `unzip`, `pdftotext`, `numpy`, `openpyxl`, `docx`, `pptx`, `pypdf`, `pandas`, `matplotlib`, `seaborn`) verified in both browsers over lazy HTTP `Range` streaming (`vm-node-fs` completed in 6.1s Chrome / 4.9s WebKit).

## Current state

| File | Change |
|---|---|
| `scripts/build-alpine-erofs.ts` | New reproducible pre-baked Alpine EROFS builder (`zig cc` host `mkfs.erofs` + `unkernel/node` guest overlay tar stream) |
| `scripts/pack-dist.ts` | Wired `ensureCustomAlpineErofs()` → `dist/distros/alpine.erofs`; stopped emitting `dist/vm/dsh-fsd` |
| `src/worker/vm/boot.ts`, `src/worker/vm/fs-client.ts` | Removed runtime `ensureGuestFsd()` transfer; spawn baked-in `/usr/local/bin/dsh-fsd` directly |
| `src/worker/main.ts`, `tests/vm-runtime.spec.ts` | Added real `bwrap` execution confinement + pre-baked CLI/Python tool assertions |
| `.github/workflows/ci.yml` | Added `actions/cache@v4` for `node_modules/.cache/dsh-vm` |
| `conversations/261130-linux-vm-unkernel/011053-gemini-built-alpine-erofs.md` | This handoff note |

## Open tasks for the next layers

1. **Layer 1 — Full Cutover & JustBash Deletion (Atomic Commit)**:
   - Update `scripts/pack-dist.ts` `homePatch`: swap `fs-sandbox`, `subprocess`, and `sandbox` Cordis rows to `@dsh-browser/linux-runtime`; configure `spill-local` root + `office-kit` `outputDirectory` under `/tmp/dsh-guest`.
   - Override `os.tmpdir: () => '/tmp/dsh-guest'` in `src/worker/node-patches.ts` and remove `node-pty` / `node:child_process` (`just-bash`) overrides.
   - Update `src/worker/opfs-mirror.ts` (slim to metadata only under `dsh-meta-v1/`, stop seeding `/dsh/home/workspaces/default` in `MemoryVfs`, point default workspace to `/workspaces/default`).
   - Update `src/worker/workspace-ops.ts` to route ZIP export/import, `persistedUsage()`, and E2E file helpers through `GuestFsClient` under `/workspaces/default` (with symlink confinement).
   - Update `src/worker/main.ts` to remove shell-worker role (`isShellStartFrame`/`runShellProcess`), `/bin/bash` & `/bin/sh` VFS stubs, `setDefaultGitCorsProxy`.
   - Run GPT's Acceptance Test #1 (`010206`: full UI session against a Git ext4 workspace, edit via `ctx.fs`, edit via `bash`, verify watcher delivery, stale-version rejection, turn-end `workspace-changes` diff leaving Git index intact) and audit `vmSyncCallLog`; apply minimal surgical upstream patches to `vendor/deepseek-harness` (`patches/deepseek-harness.patch`) ONLY for any real sync call sites logged.
   - In the same commit, delete obsolete JustBash paths: `src/worker/shell/*`, `src/worker/pty.ts`, `just-bash`, `isomorphic-git`, `packPythonWheels()`, `pyodideVersion`/`pdfjsVersion`/`gitHosts`/`pythonWheels` from `package.json`, `__PYODIDE_VERSION__`/`__PDFJS_VERSION__` from `tsdown.config.ts`, and `/_relay/git/*` from `src/edge/worker.js`.
   - Update `tests/e2e.spec.ts` workspace path assertions (`/workspaces/default`) and verify full E2E passes on Chrome + WebKit.
2. **Layer 2 — Networking, All-Cloudflare Serving Stack & Polish**:
   - `/_relay/pkg/*`, `/_relay/wisp` (shared Node Wisp server in `scripts/serve.mjs` and Cloudflare Container), R2 serving for `alpine.erofs` (76.89 MiB > Workers `[assets]` 25 MiB cap!), `net` backend wiring in `boot.ts`, UX polish (VM boot progress, non-JSPI notice, `DiskInUseError`, `pagehide(persisted)` bfcache lock release).

## Key decisions

| Decision | Rationale |
|---|---|
| Run `mkfs.erofs --tar=f` natively on host (compiled via `zig cc`) fed by guest `tar -cf - --numeric-owner` | Compresses 262 MiB rootfs with `zstd,level=15` in seconds across all host cores (vs >5 min inside single-core Wasm), supports `unkernel`'s `--MZ --MZ-front` patch, and bypasses macOS APFS case-insensitivity and root ownership. |
| Remove PEP 668 `EXTERNALLY-MANAGED` marker in image | Lets agents and users run `pip install <pkg>` directly inside the VM sandbox without `--break-system-packages` friction. |
| Bake `/usr/local/bin/dsh-fsd` into `alpine.erofs` and delete runtime transfer | Cuts `dsh-fsd` startup from ~2.4s to ~0.7s and removes `ensureGuestFsd()` fallback code per `AGENTS.md`. |

## Blockers

- Note for Layer 2: pre-baked `alpine.erofs` is 76.89 MiB (exceeding Cloudflare Workers `[assets]` 25 MiB per-file limit), which aligns directly with the Layer 2 plan to host `.erofs` images on **Cloudflare R2** with HTTP `Range` streaming.
- Local commits remain unpushed (`main` will be 6 commits ahead of `origin/main` after committing this layer).

## Suggested next step

Execute Layer 1 (full cutover to `@dsh-browser/linux-runtime`, `os.tmpdir() → /tmp/dsh-guest`, workspace root → `/workspaces/default`, GPT Acceptance Test #1 + `vmSyncCallLog` audit, and atomic removal of `just-bash`/`isomorphic-git`/`pyodide`/`pdfjs`/`/_relay/git/*`).
