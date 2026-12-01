# Handoff Note — 011019 · gemini · implemented-linux-runtime

## Inherited context

- Thread: `conversations/261130-linux-vm-unkernel/` (continuing from `010945-gemini-implemented-node-fs-router.md`, commit `f4fa73c`).
- Prior commits on `main` (local, unpushed):
  - `72f2440`: `chore(linux): add unkernel submodule, gate prod deploy, and archive design reviews`
  - `8a2f472`: `feat(vm): add Layer 0.1 unkernel UP boot, Range serving, SW bypass, and OPFS persistence E2E`
  - `978b464`: `feat(vm): add Layer 0.2 static C dsh-fsd daemon, vsock fs-client, and Playwright benchmarks`
  - `f4fa73c`: `feat(vm): add Layer 0.3a routed node:fs/promises bridge, libreoffice-kit routing, and sync-call logger`

## Work done this session (Layer 0.3b — `@dsh-browser/linux-runtime` Cordis Plugin)

- [x] Added `src/worker/vm/bridge.ts` and registered `'@dsh-browser/vm-bridge'` in `src/worker/node-patches.ts` so packed Cordis plugins inside `dsh-host` consume the singleton VM (`getLinuxVm`, `getGuestFsClient`, `execInVm`, `GUEST_ROOTS`, `GuestFsError`, `getGuestSyncCallLog`, `clearGuestSyncCallLog`, `isGuestPath`) without duplicating `unkernel` in the VFS bundle.
- [x] Implemented `plugins/linux-runtime/` (`@dsh-browser/linux-runtime`, bundled via `tsdown.config.ts` to `plugins/linux-runtime/lib/index.js`, 38.87 kB / 9.20 kB gzip) and added it to `scripts/pack-dist.ts` `workspaces` + `rosterSet` (inactive until Layer 1 cutover):
  - `plugins/linux-runtime/src/fs.ts` — `LinuxFileSystem extends FileSystem` (`ctx.fs`, replacing `fs-sandbox`): full `resolve`, `resolveDisplayPath`, `stat`, `readText`, `readBinary`, `writeText`, `writeBinary`, `editText`, `patchText` (reusing `@deepseek-ai/dsh-fs-patch` `applyHunks` on the host), `deleteFile`, `listDir` (single-RPC sorted + `version`), `mkdir`, `watch` (`inotify` via `dsh-fsd`), `openat2` confinement with `sandboxPolicy` write-root enforcement (`FS_SANDBOX_DENIED`), and atomic `FS_STALE_VERSION` guards.
  - `plugins/linux-runtime/src/subprocess.ts` — `LinuxSubprocessRuntime extends SubprocessRuntime` (`ctx.subprocess`, replacing `subprocess-local`):
    - `resolveExecutable` and `terminalEnvironment` (`platform: 'posix'`, `/bin/bash` when present else `/bin/sh`).
    - `spawn()` over `kwtty` pipes (`pty: false`) with synchronous handle return, bounded tail-keep collectors + guest spill files under `/tmp/dsh-guest`, and `SIGTERM` → `graceMs` → `SIGKILL` cancellation.
    - `spawnTerminal()` over `kwtty` raw PTY (`pty: true`, `detachable: true`) with `unkernel.dev`-style pacing (`pty.output` always-drain loop yielding every 16 ms or 256 KiB, `pty.write()` with 64 KiB pre-open cap, direct `pty.resize()` / `SIGWINCH` forwarding).
  - `plugins/linux-runtime/src/sandbox.ts` — `LinuxSandboxProvider extends SandboxProvider` (`ctx.sandbox`, replacing `sandbox-local`): builds Linux `bwrap` argv profiles (`read-only` / `workspace-write`, mounting `/dsh/home/attachments` read-only and binding resolved writable roots), failing closed with `SandboxUnavailableError` (`SANDBOX_UNAVAILABLE`) when `bwrap` is absent.
  - `plugins/linux-runtime/src/index.ts` — exports `name`, `apply`, `LinuxFileSystem`, `LinuxSubprocessRuntime`, `LinuxSandboxProvider`.
- [x] Added `vmRuntimeProbe` control op in `src/worker/main.ts` / `src/page/control.ts` and Playwright suite `tests/vm-runtime.spec.ts` verifying all three Cordis services mounted inside a real Cordis `Context` from the packed VFS image.

## Verification results

- `npm run typecheck && npm run build`: **PASS** (`plugins/linux-runtime/lib/index.js`: 38.87 kB, packed cleanly into `dist/vfs/vfs-image.tar.gz`).
- `npx playwright test tests/vm-runtime.spec.ts`: **2 passed (13.2s)** — Chrome (5.1s) and WebKit iPhone 13 (12.7s).
- `npx playwright test tests/vm-boot.spec.ts tests/vm-fsd.spec.ts tests/vm-node-fs.spec.ts tests/vm-runtime.spec.ts --workers=2`: **8 passed (1.3m)** — Chrome + WebKit both green across all four Layer 0 suites (0 skips).
  - Note: Running 4 persistent Chrome VM contexts in parallel (`--workers=4`) caused Chrome context teardown contention (`context.close()` timeout); `--workers=2` passes reliably in 1.3m.

## Current state

| File | Change |
|---|---|
| `src/worker/vm/bridge.ts` | New internal `@dsh-browser/vm-bridge` static module for Cordis plugins |
| `src/worker/node-patches.ts` | Registered `@dsh-browser/vm-bridge` |
| `plugins/linux-runtime/*` | New `@dsh-browser/linux-runtime` Cordis plugin (`fs.ts`, `subprocess.ts`, `sandbox.ts`, `index.ts`, `package.json`) |
| `tsdown.config.ts` | Added build entry for `plugins/linux-runtime/src/index.ts` |
| `scripts/pack-dist.ts` | Added `@dsh-browser/linux-runtime` to VFS workspaces + roster (inactive until Layer 1) |
| `src/worker/main.ts`, `src/page/control.ts` | Added `vmRuntimeProbe` control op |
| `tests/vm-runtime.spec.ts` | New Chrome + WebKit E2E test for Layer 0.3b |
| `conversations/261130-linux-vm-unkernel/011019-gemini-implemented-linux-runtime.md` | This handoff note |

## Open tasks for the next layers

1. **Layer 0.4 — Pre-baked Alpine `.erofs` image (`bash`, `git`, `ripgrep`, `python3`, `bubblewrap`, `poppler-utils`, `zip`, `unzip`, `curl`, `jq`, Python office packages + `/usr/local/bin/dsh-fsd`)**:
   - Inspect `vendor/unkernel/guest/lib/image.sh` and `vendor/unkernel/guest/tools/` (`erofs-utils.sh`, `mktree.py`, etc.) to build a clean reproducible script generating our pre-baked Alpine `.erofs` with `KWDISTRO` header so `HttpBase` prefetches cleanly over HTTP `Range`.
   - Verify `bwrap` runs inside `unkernel` (`LinuxSandboxProvider.confine` succeeds with `enforcement: 'full'` and blocks writes outside `workspaceRoot` with `'read-only file system'`) plus `bash`, `git`, `rg`, `python3`, `pdftotext`, `jq`, `curl`, `zip`/`unzip`.
2. **Layer 1 — Full Cutover & JustBash Deletion (Atomic Commit)**:
   - Swap Cordis rows in `scripts/pack-dist.ts` `homePatch` (`fs-sandbox`, `subprocess`, `sandbox` → `@dsh-browser/linux-runtime`), override `os.tmpdir: () => '/tmp/dsh-guest'`, slim `opfs-mirror.ts` to metadata, update `workspace-ops.ts` to use `GuestFsClient` under `/workspaces/default`, run GPT's Acceptance Test #1 (`010206`) + check `vmSyncCallLog`, patch any real sync call sites minimally, and delete `just-bash`, `src/worker/shell/*`, `src/worker/pty.ts`, `isomorphic-git`, `packPythonWheels()`, and `/_relay/git/*` in the same commit.
3. **Layer 2 — Networking, All-Cloudflare Serving Stack & Polish**:
   - `/_relay/pkg/*`, `/_relay/wisp` (shared Node Wisp server in `scripts/serve.mjs` and Cloudflare Container), R2 `.erofs` serving, `net` backend wiring in `boot.ts`, UX polish (boot progress, non-JSPI notice, `DiskInUseError`, `pagehide(persisted)` bfcache lock release).

## Key decisions

| Decision | Rationale |
|---|---|
| Expose VM primitives via internal `'@dsh-browser/vm-bridge'` static module | Keeps `unkernel` bundled once in `worker.js` instead of duplicating Wasm/Worker glue inside `vfs-image.tar.gz`. |
| Use `unkernel` `Pty.output` + `Pty.write()` directly in `LinuxTerminalHandle` | Matches `unkernel`'s `Pty` contract (`vendor/unkernel/js/core/tty.ts`) with `unkernel.dev`-grade 16 ms / 256 KiB drain pacing and `detachable: true`. |
| Pack `@dsh-browser/linux-runtime` into `vfs-image.tar.gz` before activating it | Keeps existing `just-bash` E2E green while verifying the real packed Cordis plugin end-to-end on Chrome + WebKit. |

## Blockers

- None. Local commits remain unpushed (`main` will be 5 commits ahead of `origin/main` after committing this layer).

## Suggested next step

Implement Layer 0.4: build the pre-baked Alpine `.erofs` image with agent tools (`bash`, `git`, `ripgrep`, `python3`, office Python libs, `poppler-utils`, `zip`, `unzip`, `curl`, `jq`, `bubblewrap`) and `/usr/local/bin/dsh-fsd`, verify `bwrap` confinement and all tools in Playwright on Chrome + WebKit, write handoff note, and commit locally.
