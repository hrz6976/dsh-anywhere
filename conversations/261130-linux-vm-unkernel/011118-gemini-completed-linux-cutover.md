# Handoff Note — 011118 · gemini · completed-linux-cutover

## Inherited context

- Thread: `conversations/261130-linux-vm-unkernel/` (continuing from `011053-gemini-built-alpine-erofs.md`, commit `d863577`).
- Prior commits on `main` (local, unpushed):
  - `72f2440`: `chore(linux): add unkernel submodule, gate prod deploy, and archive design reviews`
  - `8a2f472`: `feat(vm): add Layer 0.1 unkernel UP boot, Range serving, SW bypass, and OPFS persistence E2E`
  - `978b464`: `feat(vm): add Layer 0.2 static C dsh-fsd daemon, vsock fs-client, and Playwright benchmarks`
  - `f4fa73c`: `feat(vm): add Layer 0.3a routed node:fs/promises bridge, libreoffice-kit routing, and sync-call logger`
  - `0f9a8dc`: `feat(vm): add Layer 0.3b @dsh-browser/linux-runtime Cordis plugin (fs, subprocess, sandbox)`
  - `d863577`: `feat(vm): add Layer 0.4 pre-baked Alpine EROFS builder, baked dsh-fsd, and full bwrap E2E`

## Work done this session (Layer 1 — Full Cutover to Linux VM & Atomic `just-bash` Removal)

- [x] **Activated `@dsh-browser/linux-runtime` in `scripts/pack-dist.ts`**:
  - Disabled upstream `subprocess`, `sandbox`, and `fs-sandbox` Cordis rows in `homePatch` and inserted `@dsh-browser/linux-runtime`.
  - Configured `sandbox-policy` (`workspaceRoot: '/workspaces/default'`), `office-kit` (`outputDirectory: '/tmp/dsh-guest/office-kit/outputs'`), and `spill-local` (`root: '/tmp/dsh-guest/spills'`) in `BROWSER_PLATFORM_CONFIG`.
  - Removed `packPythonWheels()` and `PythonWheelsConfig`.
- [x] **Cut over Worker shims & persistence**:
  - `src/worker/node-patches.ts`: overrode `os.tmpdir: () => '/tmp/dsh-guest'`, registered `@vscode/ripgrep` → `/usr/bin/rg` (so `tool-fs-search` spawns native Alpine `ripgrep 15.1.0`), and removed `node-pty` and `node:child_process` (`just-bash`) overrides.
  - `plugins/linux-runtime/src/subprocess.ts`: wired `stdin: 'ignore'` to real `/dev/null` via `exec "$@" </dev/null` so POSIX tools checking `S_ISCHR(fd 0)` (notably `ripgrep` with no path argument) behave identically to Node's `child_process.spawn(..., { stdio: ['ignore', ...] })`.
  - `src/worker/vm/boot.ts`: seeded `/workspaces/default/README.md` once on first boot (guarded by `/data/workspaces/.dsh-seeded`) and added `syncLinuxVmIfRunning()`.
  - `src/worker/opfs-mirror.ts`: slimmed OPFS mirror to host metadata (`dsh-meta-v1`), excluded guest-owned subpaths (`home/attachments`, `home/workspaces`, `home/office-kit`), added `'@dsh-browser/linux-runtime'` to `BROWSER_PATCH_MARKERS`, and pointed default workspace registration to `/workspaces/default`.
  - `src/worker/workspace-ops.ts`: routed `writeFile`, `readFile`, `persistedUsage`, `exportDirectory` (skipping symlinks for confinement), and `importFiles` (`allowedRoots: [root]`) across `GuestFsClient` for guest roots and `MemoryVfs` for host metadata.
  - `src/worker/main.ts`: removed shell-worker role (`isShellStartFrame`, `runShellProcess`, `shellRole`), `/bin/bash` & `/bin/sh` VFS stubs, and `setDefaultGitCorsProxy`.
  - `plugins/browser-workspace/src/client.tsx`: updated `inBrowserStorage` regex to `/^(?:\/workspaces|\/dsh\/home)(?:\/|$)/` and updated default workspace hints to `/workspaces/default`.
- [x] **Deleted obsolete `just-bash` paths in the same atomic commit**:
  - Deleted `src/worker/shell/` (10 files) and `src/worker/pty.ts`.
  - Uninstalled `just-bash`, `isomorphic-git`, and `diff` (76 packages removed; `dist/dsh-browser/worker.js` shrunk from **4.75 MB → 3.16 MB**).
  - Removed `pyodideVersion`, `pdfjsVersion`, `gitHosts`, `pythonWheels` from `package.json`, `__PYODIDE_VERSION__`/`__PDFJS_VERSION__` from `tsdown.config.ts`, and `/_relay/git/*` from `src/edge/worker.js`.
- [x] **Added GPT Acceptance Test #1 (`tests/vm-acceptance.spec.ts`) & updated `tests/e2e.spec.ts`**:
  - Verified full UI session against a Git ext4 workspace (`/workspaces/default`), mixed `ctx.fs` (`read`, `edit`) + `bwrap`-confined `bash` edits, rendered turn-end `workspace-changes` diff card (`已编辑 2 个文件`), intact pre-existing `.git/index` (`staged.txt`), and `vmSyncCallLog()` audit.
  - Updated `tests/e2e.spec.ts` workspace assertions to `/workspaces/default`, real Linux `uname`, real `git` TTY output, and promoted `pdftotext` out of `@network` (now 100% offline via pre-baked `poppler-utils`).

## Verification results

- `npm run typecheck && npm run build`: **PASS** (`worker.js` 3.16 MB, `plugins/linux-runtime/lib/index.js` 39.11 kB).
- `npx playwright test --grep-invert @network --workers=2`: **34 passed, 14 skipped (Chrome-only WebKit skips), 0 failed (3.6m)** across all 6 test suites (`tests/e2e.spec.ts`, `tests/vm-boot.spec.ts`, `tests/vm-fsd.spec.ts`, `tests/vm-node-fs.spec.ts`, `tests/vm-runtime.spec.ts`, `tests/vm-acceptance.spec.ts`) on **Chrome** and **WebKit iPhone 13**.
- **`vmSyncCallLog()` audit**: **zero** synchronous `fs.*Sync` calls touched `/workspaces` or `/dsh/home/attachments` during a live multi-step Git agent session (the only sync call under `os.tmpdir()` was `packages/boot/hmr`'s benign `dsh-hmr-clock-*` mtime probe). **Zero upstream patches to `vendor/deepseek-harness` were required.**

## Current state

| File | Change |
|---|---|
| `scripts/pack-dist.ts` | Swapped Cordis rows to `@dsh-browser/linux-runtime`; configured `sandbox-policy`, `office-kit`, `spill-local`; removed `packPythonWheels()` |
| `src/worker/node-patches.ts` | Set `os.tmpdir() → '/tmp/dsh-guest'`, `@vscode/ripgrep → /usr/bin/rg`; removed `node-pty` & `node:child_process` overrides |
| `plugins/linux-runtime/src/subprocess.ts` | Attached `/dev/null` for `stdin: 'ignore'` via `exec "$@" </dev/null` |
| `src/worker/vm/boot.ts` | Seeded `/workspaces/default/README.md` once; added `syncLinuxVmIfRunning()` |
| `src/worker/opfs-mirror.ts` | Slimmed to `dsh-meta-v1` metadata mirror; pointed default workspace to `/workspaces/default` |
| `src/worker/workspace-ops.ts` | Routed guest roots via `GuestFsClient` with symlink confinement; host metadata on `MemoryVfs` |
| `src/worker/main.ts` | Removed shell-worker role, `/bin/sh` stubs, `setDefaultGitCorsProxy` |
| `plugins/browser-workspace/src/client.tsx` | Allowed `/workspaces` in directory context menu & updated hints |
| `src/edge/worker.js`, `tsdown.config.ts`, `package.json`, `package-lock.json` | Removed `/_relay/git/*`, `just-bash`, `isomorphic-git`, `diff`, `pyodide`/`pdfjs` config |
| `src/worker/shell/*`, `src/worker/pty.ts` | Deleted |
| `tests/e2e.spec.ts`, `tests/vm-acceptance.spec.ts` | Updated E2E assertions for Linux VM + added GPT Acceptance Test #1 |
| `conversations/261130-linux-vm-unkernel/011118-gemini-completed-linux-cutover.md` | This handoff note |

## Open tasks for Layer 2 (Networking, All-Cloudflare Serving Stack & Polish)

1. **Networking (`/_relay/pkg/*` + `/_relay/wisp`)**:
   - Add `/_relay/pkg/*` allowlisted stateless HTTP proxy for `fetchRoutes` (Alpine CDN, PyPI, GitHub, etc.).
   - Add Wisp server (`/_relay/wisp`) using the same Node Wisp package/config in local `scripts/serve.mjs` and a Cloudflare Container (`wrangler.toml`, single named Container `idFromName('wisp')`, `sleepAfter`, TCP-only, `Origin` check + private-IP/port-25 blocks + env-var kill switch).
   - Wire `net: { kind: 'net', backend: { kind: 'wisp', servers: [...], routes: ... } }` in `src/worker/vm/boot.ts` and verify `@network` E2E (`curl`, `python` `urllib`/`requests`, `pip`, `git clone`).
2. **Cloudflare R2 serving for large `.erofs` images**:
   - Serve `dist/distros/*.erofs` (currently 76.89 MiB > Workers `[assets]` 25 MiB cap) from Cloudflare R2 with HTTP `Range` (`206 Partial Content`), `Accept-Ranges: bytes`, `ETag`, `Cache-Control: immutable`, and `CORS` headers.
3. **UX polish**:
   - Surface non-JSPI browser notice (referencing iOS 27+ / Chrome 137+ / Firefox 153+, per `011052-claude-estimated-browser-reach.md`), VM boot progress, OPFS single-tab `DiskInUseError` recovery, and `pagehide(persisted)` bfcache OPFS lock release.

## Key decisions

| Decision | Rationale |
|---|---|
| Bind `stdin: 'ignore'` to `/dev/null` via `exec "$@" </dev/null` | `kwtty` `pty: false` attaches a pipe on fd 0; closing it leaves `S_ISFIFO` instead of `S_ISCHR`, causing `ripgrep` (when invoked without a path arg) to read stdin instead of `.`. |
| Keep `vendor/deepseek-harness` unpatched | `vmSyncCallLog` confirmed zero sync calls on `/workspaces` or `/dsh/home/attachments` during full live Git sessions. |
| Rename OPFS mirror root to `dsh-meta-v1` | Cleanly separates host metadata from guest ext4 (`dsh-data/v1`) without legacy `just-bash` workspace migration code per `AGENTS.md`. |

## Blockers

- None. Local commits remain unpushed (`main` will be 7 commits ahead of `origin/main` after committing this layer).

## Suggested next step

Implement Layer 2: wire `unkernel` guest networking (`/_relay/wisp` shared Node Wisp server in `scripts/serve.mjs` + Cloudflare Container in `wrangler.toml`, plus `/_relay/pkg/*`), add Cloudflare R2 `.erofs` serving in `src/edge/worker.js` + `wrangler.toml`, add non-JSPI / `DiskInUseError` / `pagehide` bfcache UX polish, and verify full `@network` + offline E2E suites.
