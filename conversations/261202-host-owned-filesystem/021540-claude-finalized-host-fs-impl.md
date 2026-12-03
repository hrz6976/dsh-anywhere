# Host-owned filesystem: final implementation plan

> **Amended by `021616-claude-appendix-symlinks.md`:** symlinks are supported on the shared mounts, and decision 9 is dropped. Read the appendix together with this plan; the appendix wins where they conflict.

Supersedes the phases and store design in `021517-claude-planned-host-fs-impl.md`. Inputs:
- `021500-claude-designed-host-owned-fs.md` (direction)
- `021506-gpt-reviewed-host-fs.md` and `021513-gemini-reviewed-fs-plan.md` (first reviews)
- `021536-gemini-reviewed-impl-plan.md` (review of 021517)

I checked Gemini's 021536 claims against the code. "Verdicts" below lists what I accepted, corrected or added.

## Locked decisions (user, 2026-12-02)

1. **Host-owned files, mounted into the VM over unkernel 9p.** Delete `dsh-fsd` and the `node:fs` router.
2. **Large files live in OPFS, not the JS heap.** A large upload must not crash iOS. Patching vendored upstream is allowed (keep it small).
3. **Security is out of scope** (internal demo). No credential hiding, no filter on what the VM sees, no new sandbox hardening. Existing sandbox modes keep working as upstream behaviour.
4. **No backward compatibility.**
   - Existing data is dropped with no import and no cleanup code: testers clear site data once.
   - The filesystem may be refactored completely.
5. **No symlinks and no SQLite in WAL mode on shared mounts.** Some workspace slowdown is acceptable.
6. **File tree: a container with two volumes.** The user is root and `HOME=/root` on both sides:

   ```text
   /workspaces/            9p rw, OPFS    all workspaces; default /workspaces/default
   /root/.dsh/             9p rw, OPFS    DSH_HOME: cordis.patch.yml, .credentials.yaml,
                                          sessions/, storages/, network.json, attachments/
   /root/.dsh/cache/tmp/   9p rw          host os.tmpdir(); emptied at boot
   ```

   - **The rest of the VM's `/root`** is native and VM-only: it lives in the overlay upper on `/data` ext4. `/tmp` is VM tmpfs, and the guest keeps `TMPDIR=/tmp`.
   - **The host's `/root`** holds only `.dsh`. A path outside the two volumes names different files on each side; accepted.
   - **The installed runtime** (`/dsh/bundles`, `/dsh/config`) is host-only, unchanged and never mounted.
   - **The directory picker** opens at `/workspaces`. This needs a small upstream patch: the picker lists `homedir()` when the client gives no path (`host/directory-picker-browse/src/index.ts:218`).
7. **Bridged commands reject paths outside the shared volumes.** `ffmpeg`, `ffprobe`, `soffice`, `libreoffice` and `dsoffice` exit non-zero when an input or output path is outside `/workspaces` and `/root/.dsh`. They print one short line naming the path and telling the agent to copy it into a shared path first. Example: `ffmpeg: /tmp/a.wav is not on a shared path; copy it under /workspaces/ first`. No copy fallback.
8. **Speed is best effort.** This replaces the earlier 5× gate. In the 021552 spike, idle 9p ran 3.9–9.4× slower than ext4. Make it as fast as reasonable, but don't add complexity or give up functionality to chase a ratio. Record the measured ratios. The other Phase 0 checks still gate:
   - a 500 MiB upload and a 160 MiB guest write complete on iPhone WebKit with digests matching;
   - the Worker heap stays roughly flat as file size grows.
9. **Python venvs work in the shared workspace through a guest patch.** CPython's venv always calls `os.symlink('lib', 'lib64')` on 64-bit Linux, even with `--copies`; the interpreter symlinks already fall back to copies. Patch the guest Python prebuild (`scripts/build-alpine-erofs.ts`) to wrap only that `lib64` call in `try/except OSError: pass`. Both `python -m venv .venv` and `--copies` must then succeed on the 9p mount.
10. **The busy-guest stall is an accepted known limitation.** With a single vCPU and no cross-origin isolation, each 9p request waits about 20 ms while another guest process is using the CPU. A `git clone` beside a CPU-bound job did not finish within 45 s. Document it and don't work around it. Cross-origin isolation plus the multi-CPU kernel is a separate, later project.
11. **Sync access handles:** at most 128 idle handles stay open (LRU). Desktop WebKit failed at 244 concurrent handles in the spike.

## Verdicts on 021536

| # | Claim | Verdict |
| --- | --- | --- |
| 1.1 | Mirroring the POSIX tree in OPFS breaks hard links (attachments `link` then `unlink`, `attachment-local/src/store.ts:358,368`) and conflicts with open sync handles on rename and remove | **Accepted.** Store contents as flat blobs, keep the namespace in a manifest. Whether WebKit has `move()` no longer matters. |
| 1.2.1 | `promises.open` awaits only `whenReadable`, and `FileHandle.writeFile` writes synchronously (`fs.ts:860-863`) | **Accepted.** An async hook must open the OPFS handle before the first write. |
| 1.2.2 | `VfsOpenFile` has no `close()`, and `closeSync` does not tell the store (`types.ts:130-168`, `fs.ts:400`) | **Accepted.** |
| 1.2.3 | `whenReadable` is not awaited by `chmod`, `link`, `rename`, `truncate` or `writeFile` | **Accepted.** Namespace operations must never need a content handle. With a manifest, they don't. |
| 1.2.4 | `VfsMutation` carries full `bytes`, but `fs-watch` never reads them | **Accepted.** Confirmed: no `bytes` use in `fs-watch.ts`. `OpfsVfs` emits mutations without content. |
| 1.2.5 | Preload only small config files | **Accepted.** Workspace files and attachments stay lazy. |
| 1.3 | 9p adapter: `a+` for read-and-append, wire `close` and `fsync`, create the blob inside async `create()`, and use `drop_caches` 3, not 2 | **All accepted.** In Linux, 1 drops the page cache, 2 drops dentries and inodes, 3 drops both. |
| 1.4.1 | A private host `/tmp` breaks the git changes panel. `workspace-changes` creates `mkdtemp(tmpdir())` on the host (`workspace-changes/src/index.ts:139`, `recorder.ts:290`) and hands `GIT_INDEX_FILE` to git in the VM (`git.ts:162`). office-kit also uses `tmpdir()` (`office-kit/src/index.ts:561`) | **Accepted.** Host `os.tmpdir()` becomes `/root/.dsh/cache/tmp`, which replaces the separate spill and office-kit settings. |
| 1.4.2 | `os.homedir()` returns the constant `DSH_HOME` (`os.ts:25-26`) | **Accepted.** Confirmed. |
| 1.4.3 | Other hard-coded `/dsh/home` and `/data/home` sites | **Accepted.** Listed under Phase 2. |
| 2 | Inject a composite `Vfs` instead of patching `MemoryVfs` internals | **Accepted.** See "Store design". |
| 3 | Phase 1 as written was a live cutover that broke attachments and workspace flows between phases | **Accepted.** Build `OpfsVfs` in isolation, then cut over in one step. |
| 4.5 | Delete `plugins/browser-workspace` | **Rejected as stated.** `src/index.ts` (14 lines) is only the prompt, but `src/client.tsx` (492 lines) is the UI: Data rows, folder upload and download. Keep the plugin and the prompt: copies still cost OPFS quota. |
| 4.6 | Skip the picker patch | **Rejected.** The user asked for it. |
| 4.3 | Clean up the old disk | **Superseded** by locked decision 4: no cleanup code. Keep `DATA_DISK_VERSION`; testers clear site data. |
| 4.4 | The extra `--ro-bind` for attachments in `sandbox.ts` is redundant | **Accepted.** Delete it with `GUEST_ROOTS`. |

Additions of my own:
- **Manifest durability:**
  - Rewriting one `meta.json` on every change costs O(files) per operation, and WebKit cannot atomically replace a file by rename.
  - So use two manifest slots, each written whole with a sequence number and a checksum; boot picks the newer valid slot. This is the same scheme as unkernel's `OpfsDisk` meta file.
  - Coalesce manifest writes: debounce them, and force one on `fsync`, `close` and `flush()`.
- **Crash ordering:**
  - Flush a blob before any manifest that names it.
  - At boot, delete blobs no manifest names.
- **Composite edges:**
  - `/`, `/root` and `/workspaces` must still list correctly: the parent directories exist in `MemoryVfs`, and the mounted store's root appears as their child.
  - `rename` and `link` across stores return `EXDEV`.
  - `subscribe` merges both stores' events.

## Store design

### Upstream patch (`webworker-runtime`, kept small)

1. **`worker-host.ts`:**
   - Add a `createVfs?: (image: MemoryVfs) => Vfs` option. Publish its result through `setActiveVfs` and every consumer that reads the store.
   - Retype the consumers that only touch the runtime image (`module-loader`, `package-assets`) so they keep the image `MemoryVfs`.
   - Add a `home` option (default `<root>/home`), and seed the image's `home/` entries into it. Today `loadVfsImage` writes them under `<root>/home`: `memory.ts:1139-1154`, `worker-host.ts:195,450`.
   - Remove the `hydrate` and `sink` options if nothing else uses them; the mirror was their only user.
2. **`storage/types.ts`:**
   - Add an optional `close?(): void` to `VfsOpenFile`.
   - Add an async `prepare(path, flags)` hook to `Vfs`, defaulting to a no-op. `MemoryVfs` keeps `whenReadable` as is.
3. **`node/builtin_modules/implemented/fs.ts`:**
   - `closeSync` calls `close?.()`.
   - Await `prepare(...)` in `promises.open`, `writeFile`, `appendFile`, `truncate`, and `WriteStream._construct`.
4. **`node/builtin_modules/implemented/os.ts`:** `homedir()` returns `process.env.HOME`, falling back to the constant.
5. **`host/directory-picker-browse`:** a `defaultPath` setting, falling back to `homedir()`.

### `src/worker/opfs-vfs.ts` (ours)

Implements `Vfs` for `/workspaces/**` and `/root/.dsh/**`. A composite in `src/worker/` routes those prefixes to it and everything else to the image `MemoryVfs`.

- **In-memory tree:** directories with a children map, plus per entry `{ blobId, size, mode, mtimeMs, nlink }`. `stat`, `readdir`, `rename`, `link`, `unlink` and `chmod` are synchronous and never touch a blob.
- **OPFS layout:** `dsh-fs-v1/blobs/<blobId>` plus `meta-a.json` and `meta-b.json`, following the durability rules above.
- **Content:**
  - `prepare()` opens or creates the blob's `FileSystemSyncAccessHandle`. Reads and writes are positioned I/O on that handle.
  - Open handles are reference-counted by descriptor. Only idle handles go into a bounded LRU of at most 128 handles (locked decision 11) that may close them.
  - A blob is deleted only when `nlink === 0` and it has no open descriptors.
- **Preload at boot:** files of 64 KiB or less under `/root/.dsh`, excluding `attachments/` and `cache/`, so sync config reads work.
  - A sync read of any other unopened file fails with the existing deferred error.
  - A sync write to a new file buffers in memory until its blob opens.
- **`/root/.dsh/cache/tmp`** is emptied at boot.
- **Mutations** carry `kind`, `path` and `entryChanged`, never content.
- **Single tab:** take an exclusive `navigator.locks` lock before loading the manifest. It covers the store and the VM. A second tab gets the existing "close the other tab" error.
- `flush()` rejects on failure, and the UI shows it.

## Phases

### Phase 0 — Measurement spike (throwaway)

Use Chrome, WebKit iPhone, and a physical iPhone if one is available. Record the results in this folder.

1. **Baseline:** a 50, 160 and 500 MiB composer upload on the current build. Record peak heap and whether the tab dies.
2. **9p workloads on a scratch mount against `/data` ext4:** small Git `clone`/`status`, `pip install` into a `--copies` venv, `pytest`, `find`/`ls -lR`, a LibreOffice conversion. Run each on an idle and a busy guest.
3. **Coherence:**
   - a host write, then an immediate guest `cat`/`stat`, with and without `echo 3 > /proc/sys/vm/drop_caches`;
   - a same-size host rewrite;
   - a host create after a guest negative lookup;
   - all of it **while an interactive shell has its working directory inside the mount**.
4. **Ownership and space:**
   - `git status` with uid 0 reported (no "dubious ownership" error);
   - `df` and `pip` with `statfs` implemented;
   - `bwrap --ro-bind / /` plus `--bind` of a workspace over 9p.
5. **WebKit:** how many sync access handles can be open at once.

Pass criteria: locked decision 8. If any criterion fails, stop and report to the user before Phase 1.

**Status (021552):** run. The data path, coherence (`drop_caches` 3, including a shell working inside the mount), uid 0, `statfs`, `bwrap` and the handle limits all passed. Remaining before Phase 1:
- Apply the venv patch (locked decision 9), then confirm that `python -m venv .venv` (with and without `--copies`), `pip install` and `pytest` run on the 9p mount. Use a pip fixture that finishes on ext4 within the measurement window.
- Re-run the Office conversion pair with equally warm Office Workers.
- Measure the **Worker** heap for the current-build uploads. 021552 sampled only the page isolate.
- Use a physical iPhone if one is available. Otherwise the iPhone 17 simulator result stands.

Record the ratios for information only (locked decision 8).

### Phase 1 — `OpfsVfs` in isolation (live app untouched)

Build `src/worker/opfs-vfs.ts` and the composite. Test them in Vitest and in a Playwright Worker harness, not in the app:
- a 500 MiB streamed write, then a digest check after reload;
- `link` + `unlink` publish with no copy;
- unlink and rename while a file is open;
- a crash between blob and manifest write, followed by orphan cleanup;
- quota failure surfaces;
- two tabs contend for the lock;
- sync config reads work right after boot.

### Phase 2 — Atomic cutover (one PR; the bridge deletion may be its second commit)

1. **Land the upstream patch** above.
2. **Mount the store:** `createVfs` returns the composite. The VM mounts `/workspaces` and `/root/.dsh` through `createKernel({ mounts })`, using the 9p adapter `src/worker/vm/vfs-9p.ts`:
   - `open`/`create` go through `prepare`, then `openFileSync`. Map flags as: read → `r`; write → `r+`; append → `a`, or `a+` when also reading. Call `truncate(0)` when the truncate flag is set. `create` checks existence first (`EEXIST`) and creates the blob before it returns.
   - `FsFile.close` calls `VfsOpenFile.close`. `FsFile.fsync` flushes the handle and the manifest.
   - Use a consistent `ino`, report `uid: 0, gid: 0`, and implement `statfs` from `navigator.storage.estimate()`.
   - `remove` checks type and emptiness. `setattr` applies size and mode, and ignores owner and times. `link` maps to `linkSync`. `symlink` returns `EOPNOTSUPP`.
3. **Coherence:** when the host has changed anything under a mount since the last drop, run `echo 3 > /proc/sys/vm/drop_caches` in the guest before spawning a subprocess and before a bridged command replies.
4. **Paths:**
   - `DSH_HOME=/root/.dsh` and `HOME=/root` on the host. Host `os.tmpdir()` is `/root/.dsh/cache/tmp` (`node-patches.ts:124`).
   - Drop the `spill-local` and `office-kit` path rows from `pack-dist.ts` and let them follow `tmpdir()`. If upstream gives them their own defaults, point those at `/root/.dsh/cache/`.
   - Guest `HOME=/root` and `TMPDIR=/tmp`. Fix `MPLCONFIGDIR` and `DEFAULT_PATH` in `plugins/linux-runtime/src/subprocess.ts:46-63`.
   - Update the remaining hard-coded paths: `wisp-fetch.ts:21-22,461,489`, `workspace-ops.ts:17`, `guest-paths.ts:11,15`.
   - Seed `/workspaces/default/README.md` on the host.
   - Set the picker's `defaultPath` to `/workspaces`.
5. **File service:** re-enable upstream `fs-sandbox` (`pack-dist.ts:109`), add `realpathSync.native` in `node-patches.ts`, and delete `plugins/linux-runtime/src/fs.ts`.
   - `sandbox.ts`, `subprocess.ts` and `workspace-ops.ts` switch to plain `node:fs`.
   - Remove `syncLinuxVmIfRunning()` from the workspace operations.
6. **Bridges:** ffmpeg and Office read and write the store directly. Copy before any transfer. Paths outside the mounts are rejected as in locked decision 7. Add a unit test for the error line.
7. **Delete:**
   - `src/worker/opfs-mirror.ts`
   - `src/guest/dsh-fsd.c`
   - `src/worker/vm/{fs-client,node-fs-router}.ts`
   - `GUEST_ROOTS` and the init-script bind mounts
   - the attachment `--ro-bind` in `sandbox.ts`
   - the fsd exports in `bridge.ts`
   - the `vmFsProbe`, `vmNodeFsProbe` and `vmSyncCallLog` controls in `probes.ts` and `main.ts`
   - the fsd steps in `scripts/build-alpine-erofs.ts`
   - the input-hash entry in `scripts/guest-prebuilds.ts`
   - the fsd tests (`tests/vm-fsd.spec.ts`, `tests/vm-node-fs.spec.ts`, `tests/unit/guest-fs-transfer.test.ts`, and the fsd parts of the bridge and VM specs)

   Then rebuild `plugins/linux-runtime/lib`, and regenerate and commit the guest prebuilds.
8. **Prompt:** reword the `browser:attachments` guidance around storage cost.
9. **E2E (Chrome and WebKit iPhone):**
   - a 500 MiB upload works, and a Python script in the VM reads it in place;
   - a VM write shows in the Files panel and survives a reload;
   - a file-tool edit followed immediately by `bash` sees the new content;
   - `dsoffice convert` and `ffmpeg`, each followed immediately by a VM read, see the output;
   - the git changes panel works;
   - the workspace ZIP export and import work;
   - the picker opens at `/workspaces`;
   - `python -m venv .venv`, `pip install` and an import work in `/workspaces/default`;
   - the 5 MiB + 17 byte attachment digest regression still passes.

### Phase 3 — Harness configuration written from the VM

1. Find which patch file Cordis watches in the `web` profile (`worker-host.ts:458`, `loaded.patchPath`).
2. Put the browser rows in a layer the user never edits, and delete `BROWSER_PATCH_MARKERS`.
3. **E2E:** an agent edits the config from the VM, Cordis applies it live, and the edit survives a reload.

## Open questions

None. Questions raised by the 021552 spike were settled by the user (2026-12-02) as locked decisions 8–11.

## Known limitations

- **Busy-guest 9p stall** (locked decision 10). Document it in the README's VM section during Phase 2.
- **No symlinks on shared mounts,** apart from the venv patch. npm `.bin` links and Git repositories that contain symlinks fail there.

## Not in scope

- Security hardening.
- Symlinks.
- SQLite or LMDB on shared mounts.
- Data import.
- ZenFS.
- Patching `MemoryVfs` internals.
