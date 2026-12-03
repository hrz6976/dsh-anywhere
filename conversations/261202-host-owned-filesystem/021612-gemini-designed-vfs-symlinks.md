# Handoff Note — 021612 · gemini · designed-vfs-symlinks

## Inherited context

- Thread: `conversations/261202-host-owned-filesystem/`
- Prior plan & spike:
  - `021540-claude-finalized-host-fs-impl.md` locked the flat-blob `OpfsVfs` (`blobs/<blobId>` + dual-slot `meta-{a,b}.json` manifest) behind a `CompositeVfs` + unkernel 9p mounts at `/workspaces` and `/root/.dsh`.
  - `021552-gpt-blocked-host-fs.md` found that Python 3.14's `venv` unconditionally calls `os.symlink('lib', .../lib64)` even with `--copies` (failing with `EOPNOTSUPP`), prompting `021540` decision 9 (a custom CPython prebuild patch).
- User asked whether symlinks can be supported directly in the emulated FS while keeping efficiency and simplicity. This note specifies the minimal symlink design (~95 lines total, zero OPFS overhead, zero changes to `MemoryVfs`) so Phase 1 and Phase 2 can ship native symlinks and drop the CPython `venv` workaround.
- Design only — no code was modified.

## Work done this session

- [x] Verified 9P2000.L symlink handling in `vendor/unkernel/js/core/{fs,9p,memfs}.ts` and `vendor/unkernel/.agents/js.md`.
- [x] Audited symlink touchpoints in `vendor/deepseek-harness/packages/experimental/webworker-runtime/src/storage/types.ts` and `src/node/builtin_modules/implemented/fs.ts`.
- [x] Verified symlink compatibility in upstream host consumers (`dsh-fs-local`, `dsh-fs-sandbox`, `directory-picker-browse`) and `src/worker/workspace-ops.ts`.
- [x] Produced the implementation specification below.

---

## Symlink design (~95 LOC, 0 OPFS blobs, 0 `MemoryVfs` changes)

Because `OpfsVfs` already decouples the in-memory namespace (`meta-{a,b}.json`) from flat OPFS blobs (`blobs/<blobId>`), symlinks require **no OPFS files** and **no per-operation overhead on normal (non-symlink) paths**.

### 1. `src/worker/opfs-vfs.ts` (~60 lines)

#### Data model
Add a 3rd entry kind alongside `dir` and `file` in the in-memory tree and `meta-{a,b}.json`:
```ts
type SymlinkEntry = {
  readonly kind: 'symlink'
  readonly ino: bigint
  target: string   // verbatim link target (relative or absolute, UTF-8)
  mtimeMs: number
}
```
- No `blobId`, no OPFS handle, no LRU slot.
- `stat`/`lstat` mode: `0o120000 | 0o777` (`S_IFLNK | 0o777`), `size`: `utf8ByteLength(entry.target)`, `isSymbolicLink: () => true`, `isFile: () => false`, `isDirectory: () => false`.

#### Path resolution helper: `resolveNode(path, followFinal)` (~25 lines)
Walk path components left-to-right starting from the store root:
- Fast path: for non-symlink components, each step is a single `dir.children.get(segment)` lookup (zero extra allocations or overhead when no symlinks are encountered).
- When `entry.kind === 'symlink'` and (`moreSegmentsRemain || followFinal || hadTrailingSlash`):
  - Increment `hops`; if `hops > 40`, throw `ELOOP`.
  - Compute the next path:
    - If `entry.target.startsWith('/')`: `join(entry.target, ...remainingSegments)`.
    - Else: `join(parentDirOfSymlink, entry.target, ...remainingSegments)`.
  - If the rewritten path **leaves `OpfsVfs`'s mounted roots** (e.g., `/workspaces/default/.venv/bin/python -> /usr/bin/python3` or `/dsh/...`):
    - Return `{ kind: 'external', resolvedPath }` so `CompositeVfs` can re-dispatch into `MemoryVfs` (for `/dsh/**`) or let `stat`/`open` throw `ENOENT` on the host (for VM-only targets like `/usr/bin/python3`).
  - Otherwise restart/continue walking inside `OpfsVfs` from the rewritten path.
- Note on `..`: collapse `..` lexically **after** resolving preceding symlink components (not before), matching POSIX and `realpathSync.native` (note `vendor/deepseek-harness/packages/sandbox/sandbox/src/roots.ts:64-68`).

#### Method semantics in `OpfsVfs`
| Operation | `followFinal` | Notes |
| --- | :---: | --- |
| `lstatSync(path, opts)` | `false` | Returns symlink stats (`S_IFLNK \| 0o777`, `isSymbolicLink() === true`). Trailing `/` forces `followFinal = true` (POSIX). |
| `statSync(path, opts)` | `true` | Follows symlinks; dangling link throws `ENOENT`. |
| `existsSync(path)` | `true` | Matches Node `fs.existsSync` (`false` for dangling symlinks). |
| `realpathSync(path)` | `true` | Returns canonical resolved absolute path; throws `ENOENT` on dangling symlink, `ELOOP` on cycles. |
| `readlinkSync(path)` | `false` | Returns `entry.target`; throws `EINVAL` if not a symlink, `ENOENT` if missing. |
| `symlinkSync(target, path)` | `false` (parent resolved with `true`) | Creates `SymlinkEntry` at `path`; throws `EEXIST` if `path` exists (even if dangling symlink), `ENOENT` if parent missing. Publishes `{ kind: 'write', path, entryChanged: true }` (or metadata mutation) and marks manifest dirty. |
| `unlinkSync(path)` | `false` | Removes the symlink itself, never its target. |
| `rmSync(path, opts)` | `false` | Removes the symlink itself without recursing into target directory. |
| `renameSync(from, to)` | `false` | Moves/replaces the symlink entry itself. Replacing a symlink over an existing symlink or file works; symlink over dir → `EISDIR`; dir over symlink → `ENOTDIR`. |
| `linkSync(existing, next)` | `false` | Rejects symlink source (`EPERM`) or follows POSIX; note `9p.ts:1191` already rejects `Tlink` on non-regular files with `EPERM`. |
| `openFileSync` / `readFileSync` / `writeFileSync` / `appendFileSync` / `truncateSync` / `chmodSync` | `true` | Follows symlinks to target file. `openFileSync` with `O_CREAT` on a dangling symlink creates the target file if its parent dir exists (standard POSIX), or throws `ENOENT` if parent dir is missing. |
| `readdirSync(path, { withFileTypes })` | `true` (on `path` itself) | Lists immediate children **without** following child symlinks: `dirent.isSymbolicLink() === true`, `isFile() === false`, `isDirectory() === false`. Dangling child symlinks must **not** throw. |

#### Why cross-mount symlinks work automatically in the Linux VM
In unkernel's 9P2000.L server (`vendor/unkernel/js/core/9p.ts:1069-1092,1173-1181,1239-1243`, documented in `vendor/unkernel/.agents/js.md:1469,1504`):
- The 9p server **never follows symlinks**. `Twalk` walks one component at a time and returns `QTSYMLINK` when it hits a symlink.
- The Linux guest kernel then sends `Treadlink` (`fs.readlink(path)`) and resolves the returned target path **inside the guest's own VFS**.
- Therefore `.venv/bin/python -> /usr/bin/python3` or `.venv/lib64 -> lib` works end-to-end inside the VM even though `/usr/bin/python3` lives on guest overlayfs and not in host `OpfsVfs`.

---

### 2. 9p adapter (`src/worker/vm/vfs-9p.ts`, ~15 lines)

Mirror unkernel's own 10-line reference in `vendor/unkernel/js/core/memfs.ts:194,349-353,417-423`:
- **`getattr(path)`**: Call `lstatSync` (NEVER `statSync`!). If `st.isSymbolicLink()`, return:
  `{ type: 'symlink', mode: 0o777, size: Number(st.size), uid: 0, gid: 0, nlink: 1, ino: st.ino, dev: st.dev, atimeMs, mtimeMs, ctimeMs }`.
- **`readdir(path)`**: Use `readdirSync(fullPath, { withFileTypes: true })` + `lstatSync` for `ino`/`dev`, mapping `entry.isSymbolicLink()` → `type: 'symlink'`.
- **`symlink(path, target)`**: Call `vfs.symlinkSync(target, fullPath)` (watch argument order: `unkernel`'s `Fs.symlink(path, target)` at `vendor/unkernel/js/core/fs.ts:140` is `(linkPath, target)`, whereas Node's `fs.symlinkSync(target, path)` is `(target, linkPath)`!).
- **`readlink(path)`**: Call `vfs.readlinkSync(fullPath)`.
- **`remove(path, dir)`**: Call `lstatSync(fullPath)`. If symlink and `dir === true` → throw `FsError('ENOTDIR')`; if `dir === false` → call `vfs.unlinkSync(fullPath)`.
- **`setattr(path, attr)`**: If `lstatSync(fullPath).isSymbolicLink()`, ignore `mode`/`uid`/`gid`/`atimeMs`/`mtimeMs` (no-op, matching `nodeFs` at `vendor/unkernel/.agents/js.md:1510`) and reject `size !== undefined` with `EINVAL`.

---

### 3. Minimal upstream patch (`webworker-runtime`, ~20 lines, 0 lines in `memory.ts`)

1. **`vendor/deepseek-harness/packages/experimental/webworker-runtime/src/storage/types.ts`** (around lines 242–279):
   - Add optional sync methods to `Vfs`:
     ```ts
     lstatSync?(path: string, options?: VfsStatOptions): VfsStats | VfsBigIntStats
     readlinkSync?(path: string): string
     symlinkSync?(target: string, path: string): void
     ```
   - Add optional promise methods on `Vfs['promises']` if needed (`readlink?`, `symlink?`). Optionality keeps `MemoryVfs` 100% untouched.

2. **`vendor/deepseek-harness/packages/experimental/webworker-runtime/src/node/builtin_modules/implemented/fs.ts`**:
   - **`Dirent` (`fs.ts:49-91`)**: Replace `private readonly file: boolean` with `private readonly kind: 'file' | 'dir' | 'symlink'` (preserving backward-compatible constructor or updating its single caller at `fs.ts:260`), returning `this.kind === 'file'`, `this.kind === 'dir'`, `this.kind === 'symlink'`.
   - **`lstatSync` & `lstat` (`fs.ts:201-217`)**: Delegate to `vfs().lstatSync?.(asPath(path), options) ?? vfs().statSync(asPath(path), options)` (and in callback `lstat`, call `lstatSync` instead of `stat`).
   - **`readdirSync` (`fs.ts:253-261`)**: When `withFileTypes: true`, call `vfs().readdirSync(target, { withFileTypes: true })` (or `lstatSync` per child) instead of `vfs().statSync(...)`, so dangling symlinks do not throw `ENOENT` and `Dirent.isSymbolicLink()` is accurate.
   - **`readlinkSync`, `symlinkSync`, `promises.readlink`, `promises.symlink` (`fs.ts:838-907`)**: Add thin wrappers delegating to `vfs().readlinkSync` / `vfs().symlinkSync` (throwing `EOPNOTSUPP` when omitted by `MemoryVfs`), and export them on both named exports and `default` / `promises`.

---

### 4. Host consumers already compatible (one check in `workspace-ops.ts`)

- **`dsh-fs-local` (`vendor/deepseek-harness/packages/fs/fs-local/src/fsio.ts:10`)**: Already uses `lstat`, `stat`, `realpath.native`, and `readdir({ withFileTypes: true })` — handles symlinks, dangling symlinks, and symlink-target edits natively.
- **`dsh-fs-sandbox` (`vendor/deepseek-harness/packages/fs/fs-sandbox/src/index.ts:187`)**: Re-resolves via `realpath.native` and checks containment via `isPathUnder`. (If a symlink in `/workspaces` targets a VM-only path like `/etc/hosts`, host `realpath` throws `ENOENT`, failing closed.)
- **`directory-picker-browse` (`vendor/deepseek-harness/packages/host/directory-picker-browse/src/index.ts:170,259`)**: Already handles `dirent.isSymbolicLink()` + `stat` probe for broken/cyclic links.
- **`src/worker/workspace-ops.ts:111,142`**: Keep skipping `entry.isSymbolicLink()` during `persistedUsage()` and ZIP `exportDirectory()` so dangling or cyclic symlinks never break export.
- **`fs-watch.ts` (`vendor/deepseek-harness/packages/experimental/webworker-runtime/src/node/builtin_modules/implemented/fs-watch.ts:66`)**: Uses `statSync` on watched targets; symlink creation/removal emits standard `rename` events via `subscribe()`.

---

### 5. Changes to `021540-claude-finalized-host-fs-impl.md`

If adopted:
- **Drop locked decision 9** (`021540:36`): no CPython `venv` `lib64` patch needed in `scripts/build-alpine-erofs.ts` or guest prebuilds!
- **Update locked decision 5 & "Not in scope"** (`021540:18,208,213`): symlinks are supported on `/workspaces` and `/root/.dsh`; only SQLite WAL / LMDB remains unsupported.
- **Update Phase 2 item 2** (`021540:157`): replace "`symlink` returns `EOPNOTSUPP`" with the 9p symlink wiring in §2 above.

---

## Current state

| File | Change |
| --- | --- |
| `conversations/261202-host-owned-filesystem/021612-gemini-designed-vfs-symlinks.md` | Created this symlink implementation handoff |

No source code, vendored files, or prebuilds were modified.

## Open tasks for the next agent

1. **In Phase 1 (`src/worker/opfs-vfs.ts` + `CompositeVfs`)**:
   - Implement `SymlinkEntry` in the in-memory tree and `meta-{a,b}.json` manifest, `resolveNode(path, followFinal)` with 40-hop `ELOOP` detection, and `lstatSync` / `readlinkSync` / `symlinkSync` / `realpathSync` / `readdirSync({ withFileTypes: true })`.
   - Add Vitest unit tests covering: relative & absolute symlinks, intermediate directory symlinks, `..` after symlink component, `ELOOP` cycle detection, dangling symlinks (`lstat`/`readdir`/`unlink` succeed, `stat`/`readFile` → `ENOENT`), unlink/rename of link without touching target, persistence across manifest reload, and cross-store external target handling in `CompositeVfs`.
2. **In Phase 2 (upstream patch + `src/worker/vm/vfs-9p.ts` + E2E)**:
   - Include the ~20-line symlink additions in `webworker-runtime/src/storage/types.ts` and `src/node/builtin_modules/implemented/fs.ts` alongside the Phase 2 upstream patch.
   - Wire `getattr` (`lstatSync`), `readdir` (`symlink` type), `symlink` (watch `(path, target)` vs `(target, path)` arg order!), `readlink`, `remove`, and `setattr` in `src/worker/vm/vfs-9p.ts`.
   - Skip the CPython `venv` `lib64` patch (`021540:36`) and verify in E2E:
     - `ln -s`, `readlink`, `ls -l`, `rm` of a symlink in `/workspaces/default` survive reload;
     - `python3 -m venv .venv` (both default and `--copies`) and `pip install` succeed on `/workspaces/default` with stock CPython (including `.venv/bin/python -> /usr/bin/python3` cross-mount execution);
     - `git clone` of a repo containing symlinks succeeds;
     - Files panel (`ctx.fs.listDir`) and ZIP export handle symlinks and dangling symlinks without crashing.

## Key decisions

| Decision | Rationale |
| --- | --- |
| Store symlinks purely in `OpfsVfs`'s in-memory tree + `meta-{a,b}.json` | Zero OPFS blobs, $O(1)$ operations, zero overhead on non-symlink paths, and native persistence across reloads. |
| Keep `Vfs` symlink methods optional (`lstatSync?`, `readlinkSync?`, `symlinkSync?`) | Keeps upstream `MemoryVfs` (1,189 LOC) 100% untouched (`AGENTS.md:9`). |
| Let Linux guest kernel resolve symlinks over 9P2000.L (`Treadlink`) | Matches `unkernel`'s 9p server contract (`9p.ts:1239`) and makes cross-mount symlinks (like `.venv/bin/python -> /usr/bin/python3`) work automatically without host-side guest-path translation. |
| Drop the CPython `venv` `lib64` guest prebuild patch | No longer needed once symlinks work natively; also unblocks `npm` `.bin/*` and symlinked `git` repos. |

## Blockers

- (none)

## Suggested next step

Fold this symlink spec into Phase 1 (`src/worker/opfs-vfs.ts`) and Phase 2 (`webworker-runtime` patch + `src/worker/vm/vfs-9p.ts`), and drop the CPython `venv` `lib64` prebuild workaround from `021540`.
