# Handoff Note — 010421 · gemini · implemented-dsh-fsd

## Inherited context

- Thread: `conversations/261130-linux-vm-unkernel/` (continuing from `010243-gemini-implemented-vm-boot.md`, commit `8a2f472`).
- Prior commits on `main` (local, unpushed):
  - `72f2440`: `chore(linux): add unkernel submodule, gate prod deploy, and archive design reviews`
  - `8a2f472`: `feat(vm): add Layer 0.1 unkernel UP boot, Range serving, SW bypass, and OPFS persistence E2E`
- Parallel upstream interface research completed for Layer 0.2/0.3 (`@deepseek-ai/dsh-fs`, `fs-sandbox`, `fs-patch`, `subprocess-local`, `sandbox-local`, `webworker-runtime/implemented/fs.ts`, `workspace-changes`).

## Work done this session (Layer 0.2 — `dsh-fsd` Guest Daemon + `GuestFsClient` + Benchmarks)

- [x] Implemented `src/guest/dsh-fsd.c` — zero-dependency static `aarch64-linux-musl` C daemon communicating over `vm.spawn({ pty: false })` stdin/stdout pipes using binary framing `[u32 headerLen LE][u32 bodyLen LE][UTF-8 JSON header][raw body bytes]`:
  - Operations: `ping` (with `/proc/self/statm` RSS reporting), `resolve` (canonicalizes longest existing prefix via `realpath` + preserves missing leaf segments), `stat`, `lstat`, `list` (single-RPC sorted directory entries with full `stat` + `ltype` metadata), `read` (full + `offset`/`length`/`maxBytes`), `writeAtomic` (temp file + `fsync` + atomic `linkat` for `createIfAbsent` or `renameat` for `replaceIfVersion` / unconditional), `append`, `mkdir`, `mkdtemp`, `unlink` (optional version guard), `rm` (recursive/force), `rename`, `copyFile`, `link`, `chmod`, `truncate`, `watch`, `unwatch`.
  - Confinement: `openat2(RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS)` anchored at matching `allowedRoots` (plus `AT_SYMLINK_NOFOLLOW` leaf check), returning `FS_SANDBOX_DENIED` on outside-root, read-only (`allowedRoots: []`), symlink-parent escape, or symlink-leaf escape attempts.
  - Event loop: `poll()` multiplexing `STDIN_FILENO` and `inotify_init1(IN_NONBLOCK | IN_CLOEXEC)` to push `{ event: "watch", watchId, mask, name }` frames asynchronously.
- [x] Wired automatic SHA-256-cached cross-compilation of `src/guest/dsh-fsd.c` via `zig cc -target aarch64-linux-musl -mcpu=generic -static -O2 -s -Wall -Wextra -Werror` into `scripts/pack-dist.ts` → `dist/vm/dsh-fsd` (**98.4 KiB**), and added `mlugg/setup-zig@v2` (`0.17.1`) to the `build` job in `.github/workflows/ci.yml`.
- [x] Implemented `src/worker/vm/fs-client.ts` (`GuestFsClient`, `GuestFsError`) and wired automatic digest-checked installation into `/data/.dsh-fsd` + resident lifecycle in `src/worker/vm/boot.ts` (`getGuestFsClient()`).
- [x] Added `tests/vm-fsd.spec.ts` covering correctness, `openat2` confinement, `inotify` push delivery, and idle vs. CPU-busy `list` latency benchmarks on both Chrome and WebKit (iPhone 13).

## Verification & benchmark results

- `npm run typecheck && npm run build`: **PASS** (`dsh-fsd` = **98.4 KiB** static `aarch64-linux-musl` ELF, zero compiler warnings).
- `npx playwright test tests/vm-boot.spec.ts tests/vm-fsd.spec.ts`: **4 passed (18.1s)** across Chrome and WebKit (iPhone 13).
- Measured `dsh-fsd` telemetry (single-core UP `unkernel` in nested Worker, `messages` transport, no COOP/COEP):

| Metric | Chrome | WebKit (iPhone 13) |
|---|---|---|
| Binary size | **98.4 KiB** | **98.4 KiB** |
| Resident RSS (`/proc/self/statm`) | **152 KiB** (0.15 MiB) | **152 KiB** (0.15 MiB) |
| `list` 1 entry — idle (p50 / p99) | **0.6 ms / 3.3 ms** | **<1 ms / 1.0 ms** |
| `list` 100 entries — idle (p50 / p99) | **9.9 ms / 12.9 ms** | **5.0 ms / 8.0 ms** |
| `list` 1 entry — CPU-busy (p50 / p99) | **20.8 ms / 34.3 ms** | **20.0 ms / 23.0 ms** |
| `list` 100 entries — CPU-busy (p50 / p99) | **29.1 ms / 40.0 ms** | **20.0 ms / 33.0 ms** |

- All functional assertions passed on both engines: binary reads (`0x00`/`0xff`) & byte ranges, `FS_ALREADY_EXISTS` / `FS_STALE_VERSION`, all 4 `openat2` confinement tests (`FS_SANDBOX_DENIED`), `copyFile` / `link` / `rename` / `mkdtemp` / `unlink`, and live `inotify` push on guest `sh` file creation.
- **Conclusion on C vs. Node `dsh-fsd`**: At **98.4 KiB** binary / **152 KiB** RSS / **0.6–9.9 ms** single-RPC latency / zero runtime dependencies on stock 3.86 MiB `alpine.erofs`, the static C daemon decisively settles the daemon language question — no Node-in-guest daemon needed.

## Current state

| File | Change |
|---|---|
| `src/guest/dsh-fsd.c` | New static aarch64 musl filesystem daemon (~850 lines pure C, `-Wall -Wextra -Werror`) |
| `src/worker/vm/fs-client.ts` | New host-side binary-framed vsock RPC client + `inotify` watch dispatcher |
| `src/worker/vm/boot.ts` | Added `ensureGuestFsd()` (SHA-256 cached install to `/data/.dsh-fsd`) and `getGuestFsClient()` |
| `scripts/pack-dist.ts` | Cross-compiles `src/guest/dsh-fsd.c` via `zig cc` (SHA-256 cached) → `dist/vm/dsh-fsd` |
| `.github/workflows/ci.yml` | Added `mlugg/setup-zig@v2` (`0.17.1`) to `build` job |
| `src/worker/main.ts`, `src/page/control.ts` | Added `vmFsProbe` control op for Layer 0.2 E2E & benchmarks |
| `tests/vm-fsd.spec.ts` | New Chrome + WebKit E2E & benchmark suite for `dsh-fsd` |
| `conversations/261130-linux-vm-unkernel/010421-gemini-implemented-dsh-fsd.md` | This handoff note |

## Open tasks for the next layer (Layer 0.3 — `node-fs-router.ts` + `@dsh-browser/linux-runtime`)

1. **Layer 0.3a — `src/worker/vm/node-fs-router.ts` + `os.tmpdir()`**:
   - Wrap `implemented/fs.ts` and `implemented/fs/promises.ts` (sharing ONE routed `promises` object across `fs.promises` and `fs/promises`) so async calls targeting `GUEST_ROOTS` (`/workspaces`, `/dsh/home/attachments`, `/tmp/dsh-guest`) route to `GuestFsClient`, while `/dsh/**` metadata stays on `MemoryVfs`.
   - Implement missing upstream exports needed by Harness: `promises.copyFile`, `realpathSync.native`, and `{ bigint: true }` `stat`/`lstat`/`FileHandle.stat()`.
   - Add a diagnostic sync-call logger on `fs.*Sync` functions whenever a path falls under `GUEST_ROOTS` (per `010206` Open Task #1) so we capture every real synchronous call site empirically.
   - Override `os.tmpdir()` → `/tmp/dsh-guest` in `src/worker/node-patches.ts` (aligning `workspace-changes`, `paths.ts`, and `sandbox` with zero upstream patch) and update `src/worker/libreoffice-kit.ts` to read/write via `node:fs/promises`.
2. **Layer 0.3b — `@dsh-browser/linux-runtime` Cordis plugin** (`plugins/linux-runtime/`):
   - Implement `LinuxFileSystem` (`ctx.fs`, replacing `fs-sandbox`, reusing `@deepseek-ai/dsh-fs-patch` on the host + `GuestFsClient` version guards & `openat2` confinement + `inotify` `watch()`).
   - Implement `LinuxSubprocessRuntime` (`ctx.subprocess`, replacing `subprocess-local`: `spawn()` over `kwtty` pipes, `spawnTerminal()` over `kwtty` raw PTY with `detachable: true`, 64 KiB pre-open input buffer, 16 ms / 256 KiB output pacing).
   - Implement `LinuxSandboxProvider` (`ctx.sandbox`, replacing `sandbox-local`: `bwrap` profiles for `read-only` / `workspace-write` with `denialSignatures: ['read-only file system']`).
3. **Layer 0.3c — Acceptance Test #1 (`010206`)**:
   - Run one full packed web session against a Git workspace on guest ext4 (edit via `ctx.fs`, edit via `bash`, check watcher + stale-version rejection + turn-end `workspace-changes` diff + inspect logged sync calls).
4. **Layer 1 — Cutover**:
   - Apply minimal upstream patches for any sync call sites surfaced by Layer 0.3c.
   - Swap Cordis rows to `@dsh-browser/linux-runtime` and delete `just-bash`, `src/worker/shell/*`, `src/worker/pty.ts`, `isomorphic-git`, `packPythonWheels()`, and `/_relay/git/*` in the same change.

## Key decisions

| Decision | Rationale |
|---|---|
| Run `dsh-fsd` over `vm.spawn({ pty: false })` stdin/stdout pipes instead of raw `AF_VSOCK` listener | Zero socket/CID/inittab boilerplate, auto-starts on demand, auto-cleans on `vm.stop()`, works on unmodified stock `alpine.erofs`, <1 ms idle RPC latency. |
| Static C daemon (`98.4 KiB`, `152 KiB` RSS) + host `@deepseek-ai/dsh-fs-patch` | Empirically settles Node-in-guest vs. C/Zig: 152 KiB RSS leaves full iOS Jetsam headroom while host JS reuses upstream diff/patch semantics verbatim. |
| Binary-framed `[u32 hdr][u32 body]` protocol | Zero base64 overhead on binary reads/writes while keeping request/response metadata trivial JSON and multiplexing `inotify` events on stdout. |
| Cross-compile via `zig cc -target aarch64-linux-musl -mcpu=generic -static -O2 -s` | Exact same flags `unkernel` uses (`vendor/unkernel/guest/lib/env.sh`), zero-warning `-Werror` build cached by source SHA-256. |

## Blockers

- None. Local commits remain unpushed per user instruction (`main` is 3 commits ahead of `origin/main` after committing this layer).

## Suggested next step

Implement Layer 0.3a (`src/worker/vm/node-fs-router.ts` with guest-path `*Sync` call logging, `promises.copyFile`, `realpathSync.native`, and `createReadStream`/`opendir` support) with unit/Playwright verification, write a handoff note, and commit locally before building `@dsh-browser/linux-runtime`.
