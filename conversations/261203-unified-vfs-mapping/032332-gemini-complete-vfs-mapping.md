# Handoff Note — 032332 · gemini · complete-vfs-mapping

## Inherited context

- Prior host-filesystem cutover (`conversations/261202-host-owned-filesystem/021652-gpt-completed-host-filesystem.md`) established one OPFS-backed `OpfsVfs` mounted into `unkernel` over 9p at `/workspaces` and `/root/.dsh`, paired with `MemoryVfs` in `CompositeVfs` for the unpacked runtime image at `/dsh`.
- Followed `AGENTS.md`: minimal/zero upstream patches, simplest clean architecture, no backward-compatibility layers.

## Work done this session

- [x] Renamed the user-facing guest package/runtime download CLI command `dsh-prefetch` to `dsh-get` in `src/worker/vm/package-install.ts` (command key, usage/examples, and unknown-component error message).
- [x] Unified the host (`CompositeVfs`) and Linux VM (`unkernel`) virtual filesystem layout around the strict subset invariant `Host VFS ⊆ VM VFS` with 4 identical shared paths:
  - `/workspaces` — persistent `OpfsVfs` volume, mounted RW over 9p (`process.cwd()` set to `/workspaces/default` before `appBoot.boot()` so tool/search fallbacks never search `/opt/dsh`).
  - `/root` (including `/root/.dsh`) — persistent `OpfsVfs` volume, mounted RW over 9p; `bwrap` keeps `--bind /root /root --ro-bind /root/.dsh /root/.dsh`; `OpfsVfs.preloadPath` remains scoped to `/root/.dsh/` (excluding `attachments/` and `cache/`).
  - `/tmp` — ephemeral `OpfsVfs` volume (`HOST_TMP = '/tmp'`, mode `0o1777`, children cleared on every `OpfsVfs.restore()`), mounted RW over 9p after unmounting Alpine's default boot `tmpfs` (`! mountpoint -q /tmp || umount -l /tmp` + `kernel.mount('/tmp', ...)`). Eliminates the `/tmp` vs `/root/.dsh/cache/tmp` split between host `os.tmpdir()` / `fs-sandbox` and VM `TMPDIR` / `bash` / `rg`, and removes the writable hole previously punched inside read-only `/root/.dsh`.
  - `/opt/dsh` (replaces `/dsh`) — packed `MemoryVfs` runtime image (`config/` and `node_modules/`, with empty `tmp/` and `workspace/` pruned), enforced read-only (`EROFS`) in `CompositeVfs` and mounted read-only over 9p (`{ fs: mountReadOnlyVfs(image, DSH_ROOT), readOnly: true }`) in `unkernel` with transparent lazy-archive loading on `open()`.
- [x] Updated `plugins/browser-workspace/src/client.tsx` (`inBrowserStorage` fixed from stale `/dsh/home` to `/workspaces`, `/root`, `/tmp`), `plugins/linux-runtime/src/sandbox.ts`, `src/worker/vm/guest-paths.ts`, `src/worker/workspace-ops.ts`, `src/worker/modules/onnx/python-shim.ts`, and `README.md`.
- [x] Updated and expanded unit and E2E tests (`tests/unit/opfs-vfs.test.ts`, `tests/unit/shared-vm-fixture.ts`, `tests/unit/office-bridge.test.ts`, `tests/unit/ffmpeg-bridge.test.ts`, `tests/unit/onnx-bridge.test.ts`, `tests/vm-boot.spec.ts`, `tests/vm-runtime.spec.ts`, `src/worker/vm/probes.ts`).
- [x] Verified with `npm run typecheck`, `npm run build`, `npm run test:unit` (9/9 files, 41/41 tests), `npm run test:cloudflare` (2/2 files, 6/6 tests), and Chrome Playwright E2E (`tests/vm-runtime.spec.ts` 1/1, `tests/vm-boot.spec.ts` 3/3).

## Current state

| File | Change |
| --- | --- |
| `src/worker/vm/package-install.ts` | Renamed `dsh-prefetch` → `dsh-get` (command name, help text, error output). |
| `src/worker/opfs-vfs.ts` | Added `USER_HOME = '/root'`, `DSH_ROOT = '/opt/dsh'`, moved `HOST_TMP` to `'/tmp'`, expanded `volume()` to `/workspaces`, `/root`, `/tmp`, exported `isWritableFlags()`, protected `DSH_HOME` in `rmSync`/`renameSync`, and cleared `HOST_TMP` children on `restore()`. |
| `src/worker/composite-vfs.ts` | Pruned empty `/opt/dsh/{tmp,workspace}`, seeded `/root`, `/tmp`, `/workspaces`, enforced `EROFS` on all host mutations outside `OpfsVfs` volumes, and updated symlink resolution target check to `DSH_ROOT`. |
| `src/worker/vm/vfs-9p.ts` | Added `mountReadOnlyVfs(store, root)` serving `MemoryVfs` over read-only 9p (including deferred lazy archives via `whenReadable()`). |
| `src/worker/vm/boot.ts` | Added `setVmImage()` / `imageReady`, mounted `/workspaces`, `/root`, and RO `/opt/dsh` at kernel boot, unmounted default guest `/tmp` tmpfs in `INIT_SCRIPT`, and mounted shared `/tmp` via `kernel.mount()`. |
| `src/worker/main.ts` | Passed `root: DSH_ROOT`, `profileOverlayPaths: ['/opt/dsh/config/browser-platform.patch.yml']`, registered `setVmImage(imageVfs)`, and set `process.cwd = () => DEFAULT_WORKSPACE_DIR`. |
| `scripts/pack-dist.ts` | Passed `root: '/opt/dsh'` to `packVfsImage(...)`. |
| `plugins/linux-runtime/src/sandbox.ts` | Deduplicated `/tmp` bind via `uniqueRoots` and removed writable hole inside `/root/.dsh`. |
| `plugins/linux-runtime/src/subprocess.ts` | Updated JSDoc spill path comment to `/tmp`. |
| `plugins/browser-workspace/src/client.tsx` | Fixed stale `inBrowserStorage` regex (`/dsh/home` → `/workspaces`, `/root`, `/tmp`). |
| `src/worker/vm/guest-paths.ts` | Updated `DEFAULT_WRITABLE_PREFIXES` to `[WORKSPACES, USER_HOME, HOST_TMP]`. |
| `src/worker/workspace-ops.ts` | Updated error message for `persistedDir` to list `/workspaces`, `/root`, `/tmp`. |
| `src/worker/modules/onnx/python-shim.ts` | Updated `_SHARED_TMP = "/tmp"` and `_SHARED_ROOTS = ("/workspaces", "/root", "/tmp")`. |
| `src/worker/vm/probes.ts` & `tests/vm-runtime.spec.ts` | Added `optDshReadOnly` assertion verifying `/opt/dsh/config/vfs-manifest.json` is readable and `/opt/dsh` is read-only inside `bwrap`. |
| `tests/unit/opfs-vfs.test.ts` | Updated tests for `/opt/dsh`, `/root`, `/tmp`, `EROFS` on `image`, and added `mountReadOnlyVfs` (lazy archive + `EROFS`) unit test. |
| `tests/unit/shared-vm-fixture.ts` & bridge tests | Mounted `/root` and added `mountTmp(kernel)` helper for `/tmp`; updated `office-bridge.test.ts` non-shared path check to `/var/tmp/nope.pdf`. |
| `tests/vm-boot.spec.ts` | Updated canonical realpath assertions to check `/workspaces/default`, `/root/.dsh`, `/tmp`, and `/opt/dsh/config/vfs-manifest.json`. |
| `README.md` | Documented updated shared 9p mount layout (`/workspaces`, `/root`, `/tmp`, RO `/opt/dsh`). |

## Open tasks for the next agent

1. Watch GitHub Actions CI (`.github/workflows/ci.yml`) on the pushed commit to verify full Chrome + WebKit E2E suites and automatic R2 upload (`vfs-image.<new-hash>.tar.gz` with `"root": "/opt/dsh"`) + Cloudflare Worker deploy.
2. Manually spot-check a bundled skill (e.g., `office` or `dsh-doc`) in the live web app to verify `glob`/`grep`/`bash` and `read` seamlessly resolve `/opt/dsh/node_modules/...` and `/tmp/...` end-to-end.

## Key decisions

| Decision | Rationale |
| --- | --- |
| Move runtime image from `/dsh` to `/opt/dsh` and mount it RO over 9p | Standard FHS location, zero upstream patches (`packVfsImage` and `createWorkerHost` already support `root`), zero extra RAM/OPFS/network cost, and makes bundled skills/assets visible to VM `rg`/`bash`/`python3` at identical paths. |
| Mount full `/root` and ephemeral `/tmp` over 9p from `OpfsVfs` | Eliminates host↔VM split-brain for `~` dotfiles and `/tmp` scratch/spill files (`fs-sandbox`, `glob`/`grep`, `bash`, and WASM bridges all see the same paths), avoids blowing mobile RAM on large temp files, and keeps `/root/.dsh` 100% read-only inside `bwrap`. |
| Unmount default guest `/tmp` tmpfs in `INIT_SCRIPT` before `kernel.mount('/tmp', ...)` | `unkernel`'s `kwbox 9p` rejects overmounting an existing mountpoint (`EBUSY`), so unmounting the boot tmpfs first gives a clean direct 9p mount at `/tmp` with no alias mountpoint. |
| Override `process.cwd()` to `/workspaces/default` in `createVfs` | Prevents any upstream fallback (`working-directory`, `tool-fs-search`, `bash-local`) from defaulting into `/opt/dsh` and matching `node_modules/`. |
| Reject host writes outside `OpfsVfs` volumes with `EROFS` in `CompositeVfs` | Prevents host code from silently writing ephemeral ghost files into `MemoryVfs` that diverge from the VM. |

## Blockers

- (none)

## Suggested next step

Monitor the CI workflow run on `main` for the pushed commit to confirm Chrome + WebKit E2E pass and the updated `vfs-image` is published to R2 and deployed.
