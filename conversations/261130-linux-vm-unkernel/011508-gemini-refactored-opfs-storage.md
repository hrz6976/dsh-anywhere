# Handoff Note — 011508 · gemini · refactored-opfs-storage

## Inherited context

- Thread: `conversations/261130-linux-vm-unkernel/`
- Prior notes:
  - See `conversations/261130-linux-vm-unkernel/011135-gemini-completed-layer2-cloudflare-stack.md`
  - See `conversations/261130-linux-vm-unkernel/011343-gemini-researched-r2-erofs.md`
- Governing principles (`AGENTS.md`): simplest implementation meeting current requirements, zero backward-compatibility or fallback layers unless requested, modular separation of concerns.

## Work done this session

- [x] **Removed all non-OPFS (`memory` / `idb`) storage fallbacks**:
  - Removed `MemoryOnlyMirror` and `'memory'` backend union from `src/worker/opfs-mirror.ts`; `createDurableMirror()` now strictly requires OPFS `FileSystemSyncAccessHandle`.
  - Removed `'idb'` fallback and `resetDataDisk(..., { backend: 'idb' })` from `src/worker/vm/boot.ts`; `getVmStatus()` and `bootOnce()` require `opfsAvailable()` and pin `backend: 'opfs'`.
  - Narrowed `StorageStatus` and `VmStatus` contracts to `'opfs'` across `src/shared/protocol.ts`, `src/page/control.ts`, `plugins/browser-workspace/src/client.tsx`, `tests/vm-boot.spec.ts`, and `tests/e2e.spec.ts`.
- [x] **Cleaned up VM lifecycle, router, and sandbox bugs from code review**:
  - Added `getGuestFsClientIfRunning()` in `src/worker/vm/boot.ts` and wired it in `src/worker/workspace-ops.ts` so opening Settings (`storageStatus` / `persistedUsage`) never cold-boots the Linux VM; fixed `kernel.exited` race across VM restarts, included `GUEST_ROOTS.attachments` in `persistedUsage()`, and handled `FS_NOT_FOUND` cleanly in `readFile()`.
  - Extracted 481 lines of Layer-0 test probes out of `src/worker/main.ts` (`694 → 212` lines) into `src/worker/vm/probes.ts`.
  - Fixed `promises.cp` `EISDIR` enforcement and `GuestFileHandle.write` string encoding / position tracking in `src/worker/vm/node-fs-router.ts`.
  - Filtered missing `additionalWritableRoots` and bound `/tmp` + sandbox metadata in `plugins/linux-runtime/src/sandbox.ts`; prepended `/run/kw/bin` to `DEFAULT_PATH` and configured `MPLCONFIGDIR` in `plugins/linux-runtime/src/subprocess.ts`.

## Current state

| File | Change |
| --- | --- |
| `src/worker/opfs-mirror.ts` | Deleted `MemoryOnlyMirror`; enforced OPFS `FileSystemSyncAccessHandle` |
| `src/worker/vm/boot.ts` | Enforced `backend: 'opfs'`, added `getGuestFsClientIfRunning()`, fixed `kernel.exited` race |
| `src/worker/main.ts` & `src/worker/vm/probes.ts` | Extracted Layer-0 VM probes into `probes.ts` |
| `src/worker/workspace-ops.ts` | Avoided cold VM boot on `persistedUsage()`, added attachments usage & `FS_NOT_FOUND` handling |
| `src/worker/vm/node-fs-router.ts` | Fixed `cp` `EISDIR` check and `GuestFileHandle.write` overloads |
| `plugins/linux-runtime/src/{sandbox,subprocess}.ts` | Hardened `bwrap` bind mounts, `/run/kw/bin` `PATH`, and `MPLCONFIGDIR` |
| `src/shared/protocol.ts`, `src/page/control.ts`, `plugins/browser-workspace/src/client.tsx` | Narrowed storage & VM backend types/UI to OPFS-only |

## Open tasks for the next agent

1. Land clustered two-layer EROFS (`--sort=tar --nofrag-first`, `chunkSize: 2 MiB`) + content-hashed Static Assets / R2 distribution per `011343-gemini-researched-r2-erofs.md`.
2. Land modular `src/worker/modules/{python,ffmpeg,office}/` capability modules and shared `src/worker/vm/ephemeral-worker.ts`.
3. Stage the newly built single-threaded `dsh-libreoffice-kit` WASM (`USE_PTHREADS=0`) artifacts and run full Vitest + Playwright verification.

## Key decisions

| Decision | Rationale |
| --- | --- |
| Require OPFS `FileSystemSyncAccessHandle` everywhere and delete `idb` / `memory` fallbacks | Per `AGENTS.md` and explicit product direction, OPFS is the sole supported storage backend; removing dead fallback paths eliminates split-brain persistence states. |
| Bind `/tmp` (instead of `--tmpfs /tmp`) in `workspace-write` `bwrap` mode while keeping `read-only` mode immutable | Allows host-bridged tools (`dsh-fsd`, `ffmpeg`, `dsoffice`) and guest subprocesses inside the dedicated per-tab VM to see the same `/tmp` files without cross-namespace disappearance. |

## Blockers

- (none)

## Suggested next step

Proceed immediately to the clustered two-layer EROFS & content-hashed R2/Static Assets commit.
