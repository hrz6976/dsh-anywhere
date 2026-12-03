# Appendix to 021540: symlinks on the shared mounts

Amends `021540-claude-finalized-host-fs-impl.md`. Where the two conflict, this appendix wins. It adopts Gemini's symlink design in `021612-gemini-designed-vfs-symlinks.md`, with the adjustments below. Read 021612 for the full method-by-method table; this appendix records what is decided and what changes in 021540.

## Decisions (user, 2026-12-02)

1. **Symlinks are supported on `/workspaces` and `/root/.dsh`.** This replaces 021540 locked decision 5's "no symlinks" clause and the "no symlinks" known limitation.
   - The only shared-mount limit left is shared writable mmap: no SQLite in WAL mode, LMDB, or writable `numpy.memmap`.
2. **Locked decision 9 (the CPython venv `lib64` patch) is dropped.**
   - Do not patch `scripts/build-alpine-erofs.ts` or the guest prebuilds.
   - Stock `python -m venv` must work.

## Design summary (from 021612)

- **Symlinks are a third entry kind** in the `OpfsVfs` tree and the manifest: `{ kind: 'symlink', ino, target, mtimeMs }`, with the target stored verbatim.
  - No blob, no handle, no LRU slot.
  - `lstat` reports `S_IFLNK | 0o777`, with the target's UTF-8 byte length as the size.
- **`resolveNode(path, followFinal)`** walks the path one component at a time.
  - It follows a link when more components remain, when `followFinal` is set, or when the path has a trailing slash.
  - It joins relative targets to the link's parent directory.
  - It raises `ELOOP` after 40 hops.
  - Plain paths cost one map lookup per component.
- **Which operations follow the final component:**

  | Follow | Don't follow |
  | --- | --- |
  | `stat`, `existsSync`, `realpath`, open, read, write, truncate, `chmod`, and the directory argument of `readdir` | `lstat`, `readlink`, `unlink`, `rm`, `rename`, the link path of `symlink` |

  `readdir` with file types reports child links as links and never throws for a broken child link. `link` on a symlink returns `EPERM` (unkernel's 9p already refuses this, `9p.ts:1191`).
- **The guest resolves links over 9p.** unkernel's 9p server never follows links: it reports the link, and the guest kernel reads the target and resolves it in its own filesystem (`vendor/unkernel/js/core/9p.ts`, `.agents/js.md`). So a link from a shared mount to a VM-only path, such as `.venv/bin/python -> /usr/bin/python3`, works in the VM unchanged.

## Adjustments to 021612

1. **Host link creation stays.** `OpfsVfs.symlinkSync` is required anyway, because the 9p adapter calls it. Exposing it through `node:fs` (`symlinkSync`, `promises.symlink`) costs a few lines, as 021612 specifies.
2. **Don't tidy paths in the composite.** The composite routes by path prefix but passes the **original** path to `OpfsVfs`. `..` must be applied after the links before it are resolved, as POSIX requires. Upstream code that tidies paths itself (`path.resolve`) behaves like it does on a real machine; that's acceptable.
3. **VM-only targets are broken links on the host.** When a link resolves outside `/workspaces` and `/root/.dsh`:
   - if the target is under `/dsh/**`, the composite looks it up in the image `MemoryVfs`;
   - otherwise (`/usr/...`, the VM's own `~`, `/tmp`), host `stat`, `open` and `realpath` return `ENOENT`.

   `lstat`, `readlink` and `readdir` still work on such links. **Do not translate VM paths on the host.** The agent's file tools can't read through such links; the VM shell can. `fs-sandbox` therefore refuses them, which is the expected behaviour.
4. **Size:** plan for about 200–300 lines of code plus tests, not about 95.
5. **ZIP export keeps skipping symlinks** (`workspace-ops.ts`), as it does today. Accepted. Usage accounting also skips links.

## Changes to 021540

### Locked decisions

- **Decision 5 (file tree):** remove "no symlinks" from the accepted costs. Symlinks behave as normal POSIX links on the shared mounts, with the host caveat in adjustment 3.
- **Decision 9:** deleted. No venv patch.

### Upstream patch (Store design § Upstream patch)

Add the following to the `webworker-runtime` patch. `MemoryVfs` stays untouched; all three methods are optional:

- **`storage/types.ts`:** optional `lstatSync?`, `readlinkSync?` and `symlinkSync?` on `Vfs`, plus optional `readlink?` and `symlink?` on `Vfs['promises']`.
- **`node/builtin_modules/implemented/fs.ts`:**
  - `Dirent` keeps its kind (`file | dir | symlink`) instead of a file/not-file flag, and its `isSymbolicLink()` reports correctly.
  - `lstatSync` and callback `lstat` use `vfs().lstatSync?.(...)`, falling back to `statSync`.
  - `readdirSync` with `withFileTypes` uses the store's typed listing instead of `statSync` on each child, so a broken child link doesn't throw.
  - Add `readlinkSync`, `symlinkSync`, `promises.readlink` and `promises.symlink`. They throw `EOPNOTSUPP` when the store lacks the method. Export them on the named exports, `default` and `promises`.

### Phase 1 (`OpfsVfs` in isolation)

- Implement the symlink entry, `resolveNode`, `lstatSync`, `readlinkSync`, `symlinkSync`, a `realpathSync` that resolves links, and `readdirSync({ withFileTypes })` that reports links.
- In the composite, route without tidying the path. Hand targets under `/dsh/**` to `MemoryVfs`, and return `ENOENT` for VM-only targets.
- **Add these Vitest cases:**
  - relative and absolute links;
  - a link in the middle of a path;
  - `..` after a link;
  - a loop stopped with `ELOOP` after 40 hops;
  - broken links: `lstat`, `readdir` and `unlink` succeed, while `stat` and `readFile` return `ENOENT`;
  - `unlink` and `rename` of a link leave its target untouched;
  - links survive a manifest reload;
  - composite handling of targets under `/dsh` and of VM-only targets.

### Phase 2 (cutover)

- **9p adapter (`src/worker/vm/vfs-9p.ts`).** This replaces "`symlink` returns `EOPNOTSUPP`":
  - `getattr` uses `lstatSync`, never `statSync`, and returns `type: 'symlink'` for links.
  - `readdir` maps child links to `type: 'symlink'`.
  - `symlink(path, target)` calls `vfs.symlinkSync(target, path)`. Mind the order: unkernel's `Fs.symlink(path, target)` (`vendor/unkernel/js/core/fs.ts:140`) takes its arguments in the opposite order to Node's `symlinkSync(target, path)`.
  - `readlink` calls `readlinkSync`.
  - `remove` on a link with `dir === true` returns `ENOTDIR`; otherwise it calls `unlinkSync`.
  - `setattr` on a link ignores mode, owner and times, and returns `EINVAL` for a size change.
- **E2E additions** (Chrome and WebKit iPhone):
  - in `/workspaces/default`: `ln -s`, `readlink`, `ls -l`, then `rm` the link; the links survive a reload;
  - stock `python -m venv .venv`, with and without `--copies`, then `pip install` and an import. `.venv/bin/python` runs through its link to `/usr/bin/python3`;
  - `git clone` of a repository containing symlinks, then `git status` is clean;
  - the Files panel lists a working link and a broken link without errors, and ZIP export completes with both present.
- Replace the earlier venv E2E item in 021540 Phase 2 item 9 with the venv item above.

### Known limitations (replace the 021540 list)

- **Busy-guest 9p stall** (locked decision 10).
- **No shared writable mmap on shared mounts:** SQLite in WAL mode, LMDB, writable `numpy.memmap`.
- **Host file tools can't follow links to VM-only paths** (adjustment 3).
- **ZIP export omits symlinks.**
