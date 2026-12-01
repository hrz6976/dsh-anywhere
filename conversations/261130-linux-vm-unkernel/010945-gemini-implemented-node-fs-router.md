# Handoff Note — 010945 · gemini · implemented-node-fs-router

## Inherited context

- Thread: `conversations/261130-linux-vm-unkernel/` (continuing from `010421-gemini-implemented-dsh-fsd.md`, commit `978b464`).
- Prior commits on `main` (local, unpushed):
  - `72f2440`: `chore(linux): add unkernel submodule, gate prod deploy, and archive design reviews`
  - `8a2f472`: `feat(vm): add Layer 0.1 unkernel UP boot, Range serving, SW bypass, and OPFS persistence E2E`
  - `978b464`: `feat(vm): add Layer 0.2 static C dsh-fsd daemon, vsock fs-client, and Playwright benchmarks`

## Work done this session (Layer 0.3a — Routed `node:fs` / `node:fs/promises` + Sync-Call Logger)

- [x] Implemented `src/worker/vm/node-fs-router.ts`:
  - Routes async `node:fs/promises` (`readFile`, `writeFile`, `appendFile`, `mkdir`, `mkdtemp`, `readdir`, `stat`, `lstat`, `realpath`, `rm`, `unlink`, `rename`, `access`, `chmod`, `cp`, `copyFile`, `link`, `open`, `opendir`, `truncate`, `watch`), callback `stat`/`lstat`/`realpath`/`realpath.native`, and `createReadStream`/`createWriteStream` targeting `GUEST_ROOTS` (`/workspaces`, `/dsh/home/attachments`, `/tmp/dsh-guest`) to `GuestFsClient`.
  - Leaves all other paths (`/dsh/bundles`, `/dsh/home/sessions`, `.credentials.yaml`, etc.) on host `MemoryVfs`.
  - Shares one memoized `routedPromises` object across `fs.promises` and `node:fs/promises`, preserving `Dirent` / `instanceof` identity (`GuestDirent extends baseFs.Dirent` with accurate `isSymbolicLink()`).
  - Implements upstream-missing exports needed by Harness: `promises.copyFile` (supporting intra-guest zero-roundtrip copy and cross-store guest↔host copy) and `realpathSync.native`.
  - Implements `{ bigint: true }` `stat`/`lstat`/`FileHandle.stat()` with exact `BigInt` `dev`, `ino`, `size`, `mtimeNs`, `ctimeNs`.
  - Implements `GuestFileHandle` honoring numeric `O_CREAT | O_EXCL | O_WRONLY` flags (used by `attachment-local`).
  - Preserves POSIX `EXDEV` on cross-store `rename` and `link`.
  - Instruments all `fs.*Sync` methods with a diagnostic ring buffer (`getGuestSyncCallLog()` / `clearGuestSyncCallLog()`) recording `{ op, path, caller }` whenever a sync call touches a guest root.
- [x] Wired `getRoutedNodeFsModules()` into `src/worker/node-patches.ts` (`fs`, `node:fs`, `fs/promises`, `node:fs/promises`).
- [x] Updated `src/worker/libreoffice-kit.ts` (`reamkit`) to read/write via `readRoutedFileBytes`/`writeRoutedFileBytes`, making Office sidebar preview work seamlessly for files on either `MemoryVfs` or guest `ext4`.
- [x] Added `vmNodeFsProbe` / `vmSyncCallLog` control ops and Playwright suite `tests/vm-node-fs.spec.ts`.

## Verification results

- `npm run typecheck && npm run build`: **PASS**
- `npx playwright test tests/vm-node-fs.spec.ts`: **2 passed (10.4s)** — Chrome (5.8s) and WebKit iPhone 13 (9.9s) both verified `readFile`/`writeFile`, `BigInt` `stat`, `realpath`, byte-range `createReadStream`, symlink `lstat`/`Dirent`, `opendir`, `O_CREAT|O_EXCL` `FileHandle`, cross-store `copyFile`, cross-store `EXDEV` on `rename`/`link`, `mkdtemp` under `/tmp/dsh-guest`, `realpathSync.native`, and sync-call logging.
- `npx playwright test tests/e2e.spec.ts --project chrome --grep "boot|upload|permissions|terminal" --grep-invert @network`: **6 passed (37.0s)** — zero regressions (`boot`, `upload`, `permissions`, `terminal`, `gitPermissions`, `gitTerminal`).

## Current state

| File | Change |
|---|---|
| `src/worker/vm/node-fs-router.ts` | New routed `node:fs` / `node:fs/promises` bridge + sync-call logger + `readRoutedFileBytes`/`writeRoutedFileBytes` |
| `src/worker/node-patches.ts` | Registered routed `fs` / `node:fs` / `fs/promises` / `node:fs/promises` modules |
| `src/worker/libreoffice-kit.ts` | Switched from `MemoryVfs` sync reads/writes to `readRoutedFileBytes`/`writeRoutedFileBytes` |
| `src/worker/main.ts`, `src/page/control.ts` | Added `vmNodeFsProbe` and `vmSyncCallLog` control ops |
| `tests/vm-node-fs.spec.ts` | New Chrome + WebKit E2E test for Layer 0.3a |
| `conversations/261130-linux-vm-unkernel/010945-gemini-implemented-node-fs-router.md` | This handoff note |

## Open tasks for the next layer (Layer 0.3b & Layer 0.4)

1. **Layer 0.3b — `plugins/linux-runtime/` (`@dsh-browser/linux-runtime`)**:
   - Register internal `'@dsh-browser/vm-bridge'` static module in `src/worker/node-patches.ts` exposing `{ getLinuxVm, getGuestFsClient, execInVm, GUEST_ROOTS, GuestFsError, getGuestSyncCallLog }`.
   - Build Cordis plugin `plugins/linux-runtime/` implementing:
     - `LinuxFileSystem` (`ctx.fs`, replacing `fs-sandbox`, reusing `@deepseek-ai/dsh-fs-patch` on the host, `GuestFsClient` atomic version guards + `openat2` confinement + `inotify` `watch()`).
     - `LinuxSubprocessRuntime` (`ctx.subprocess`, replacing `subprocess-local`: `spawn()` over `kwtty` pipes + `spawnTerminal()` over `kwtty` raw PTY with `detachable: true`, 64 KiB pre-open input buffer, 16 ms / 256 KiB output pacing).
     - `LinuxSandboxProvider` (`ctx.sandbox`, replacing `sandbox-local`: `bwrap` profiles for `read-only` / `workspace-write`).
   - Verify `LinuxFileSystem`, `LinuxSubprocessRuntime`, and `LinuxSandboxProvider` directly in Playwright before cutting over Cordis rows.
2. **Layer 0.4 — Pre-baked Alpine `.erofs` image (`bash`, `git`, `ripgrep`, `python3`, `bubblewrap`, `poppler-utils`, `zip`, `unzip`, `curl`, `jq`)**:
   - Build a clean script to produce the pre-baked Alpine `.erofs` with agent tools + `/usr/local/bin/dsh-fsd` baked in, and run GPT's Acceptance Test #1 (`010206`: full UI session against a Git ext4 workspace, `ctx.fs` edit, `bash` edit, watcher + stale-version rejection + turn-end `workspace-changes` diff + inspect `vmSyncCallLog`).
3. **Layer 1 — Cutover**:
   - Apply minimal upstream patches for any sync call sites surfaced by `vmSyncCallLog`.
   - Swap Cordis rows to `@dsh-browser/linux-runtime`, override `os.tmpdir()` → `/tmp/dsh-guest`, move default workspace to `/workspaces/default`, update `workspace-ops.ts` + `opfs-mirror.ts`, and delete `just-bash`, `src/worker/shell/*`, `src/worker/pty.ts`, `isomorphic-git`, `packPythonWheels()`, and `/_relay/git/*` in the same commit.

## Key decisions

| Decision | Rationale |
|---|---|
| Keep `os.tmpdir()` at `/dsh/tmp` until Layer 1 cutover | Avoids booting the Linux VM during existing `just-bash` tests while keeping Layer 0.3a 100% additive and zero-regression. |
| Route `libreoffice-kit.ts` through `readRoutedFileBytes`/`writeRoutedFileBytes` | Keeps `reamkit` pure-JS Office preview working transparently across both `MemoryVfs` and guest `ext4`. |
| Enforce `EXDEV` on cross-store `rename`/`link` while supporting cross-store `copyFile`/`cp` | Preserves real POSIX semantics (`010206` Open Task #4) while letting `workspace-changes` and bundle installs copy cleanly across stores. |

## Blockers

- None. Local commits remain unpushed (`main` is 4 commits ahead of `origin/main` after committing this layer).

## Suggested next step

Implement Layer 0.3b (`plugins/linux-runtime/` implementing `LinuxFileSystem`, `LinuxSubprocessRuntime`, and `LinuxSandboxProvider`, exposed via `'@dsh-browser/vm-bridge'`) with Playwright verification, handoff note, and local commit.
