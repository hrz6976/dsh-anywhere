# Handoff Note — 010243 · gemini · implemented-vm-boot

## Inherited context

- Thread: `conversations/261130-linux-vm-unkernel/` (see `010206-gpt-reviewed-filesystem-boundary.md`, `010221-gemini-designed-cloudflare-stack.md`, `010225-claude-reviewed-cloudflare-stack.md`).
- Previous foundation commit on `main`: `72f2440` (`chore(linux): add unkernel submodule, gate prod deploy, and archive design reviews`) — pinned `vendor/unkernel` at `v0.3.0-261130-3ef745b`, archived the design reviews, and gated `.github/workflows/ci.yml` `deploy` to `workflow_dispatch`.
- Working rule from user: build layer by layer, verify each atomic piece with tests, write a handoff note, commit locally, and do not push yet.

## Work done this session (Layer 0.1 — VM Boot, Range Serving, SW Bypass & OPFS Persistence)

- [x] Installed exact `unkernel@0.3.0-261130-3ef745b` in `package.json` / `package-lock.json`.
- [x] Updated `scripts/pack-dist.ts` to emit:
  - Stripped single-core UP `dist/vm/unkernel.wasm` (10.06 MiB, stripped from 12.10 MiB via `vendor/unkernel/js/core/kpatch.ts`'s `withoutSmpPatch()`).
  - Cached `dist/distros/alpine.erofs` (3.86 MiB, downloaded once from GitHub Release `v0.3.0-261130-3ef745b` into `node_modules/.cache/dsh-vm/`).
  - Kept both `/vm/` and `/distros/` outside Workbox precache (precache stays at 1.07 MB) and added matching `_headers` entries.
- [x] Updated `scripts/serve.mjs` to serve `.wasm` / `.erofs` MIME types and support HTTP `Range` (`206 Partial Content`, `Content-Range`, `Accept-Ranges: bytes`, `ETag`, `HEAD`) via `createReadStream`.
- [x] Updated `src/sw/sw.ts` to bypass `/distros/` and any request carrying a `Range` header so `cache.put()` never rejects on `206 Partial Content`.
- [x] Implemented `src/worker/vm/boot.ts` — lazy singleton UP `unkernel` lifecycle in a nested Worker (`worker: true, cpus: 1`), OPFS-backed ext4 `/data` disk (`dsh-data` / `v1`, falling back to `idb` only if OPFS is unavailable), canonical `mount --bind` initialization for `/workspaces` (`/data/workspaces`), `/dsh/home/attachments` (`/data/attachments`), and `/tmp/dsh-guest` (`/data/tmp`), plus `execInVm()`, `stopLinuxVm()`, and `resetLinuxVmData()`.
- [x] Wired `vmStatus`, `vmExec`, `vmStop` (and `resetLinuxVmData()` inside `resetStorage`) in `src/worker/main.ts` and `src/page/control.ts` while leaving `just-bash` completely intact so `main` stays working.
- [x] Added `tests/vm-boot.spec.ts` and verified with Playwright across **both Chrome and WebKit (iPhone 13)** plus full non-network regression pass on `tests/e2e.spec.ts`.

## Verification results

- `npm run typecheck && npm run build`: **PASS** (`worker.js` bundled cleanly in 614 ms; `unkernel.wasm` UP = 10.06 MiB; `alpine.erofs` = 3.86 MiB; Workbox precache = 60 entries / 1.07 MB).
- `npx playwright test tests/vm-boot.spec.ts`: **2 passed (15.4s)** — **both `chrome` (12.3s) and `webkit` iPhone 13 (15.0s) passed without skipping!** Confirmed empirically:
  - Playwright's WebKit supports Wasm JSPI and nested `unkernel` Worker boot (`Linux aarch64`).
  - `/distros/alpine.erofs` serves `206 Partial Content` (`KWDISTRO` header verified) cleanly with the Service Worker active.
  - `realpath` on `/workspaces/default`, `/dsh/home/attachments`, and `/tmp/dsh-guest` returns the exact canonical bind-mounted paths.
  - Files and symlinks created on `/workspaces/default` persist across a full page reload on OPFS `ext4` (`backend === 'opfs'`) and are cleanly wiped by `resetStorage()`.
- `npx playwright test tests/e2e.spec.ts --project chrome --grep-invert @network`: **18 passed (1.1m)** — zero regressions to existing `just-bash` functionality.

## Current state

| File | Change |
|---|---|
| `package.json`, `package-lock.json` | Added `unkernel@0.3.0-261130-3ef745b` |
| `scripts/pack-dist.ts` | Added `packLinuxVmAssets()` (UP `.wasm` stripping + cached `alpine.erofs`) and `_headers` entries |
| `scripts/serve.mjs` | Added `.wasm`/`.erofs` MIME types and streaming HTTP `Range` (`206`) + `HEAD` + `ETag` support |
| `src/sw/sw.ts` | Bypass `/distros/` and `Range` requests |
| `src/worker/vm/boot.ts` | New Linux VM boot, bind-mount init, exec, stop, and OPFS reset module |
| `src/worker/main.ts`, `src/page/control.ts` | Wired `vmStatus`, `vmExec`, `vmStop`, and VM reset in `resetStorage` |
| `tests/vm-boot.spec.ts` | New Chrome + WebKit E2E test for Layer 0.1 |
| `conversations/261130-linux-vm-unkernel/010243-gemini-implemented-vm-boot.md` | This handoff note |

## Open tasks for the next layer (Layer 0.2 & Layer 0.3)

1. **Layer 0.2 — `dsh-fsd` prototype + benchmark (Node vs. C/Zig)**:
   - Implement a minimal guest `dsh-fsd` over vsock (e.g. port 1030) supporting `resolve`, `stat`/`lstat`, `list` (+stat in 1 RPC), `read`, version-checked `writeAtomic`, `mkdir`, `rename`, `unlink`, `link`, `openat2` confinement, and single-directory `inotify`.
   - Measure RSS, cold-start time, and RPC p50/p99 (1-entry and 100-entry `list`, idle vs. CPU-busy guest) per `010206` & `010225`.
2. **Layer 0.3 — `fs-client.ts` + `node-fs-router.ts` + `linux-runtime` + sync-call logger**:
   - Wire `node-fs-router.ts` for the 3 bind-mounted roots (`/workspaces`, `/dsh/home/attachments`, `/tmp/dsh-guest`) with a logger capturing any `fs.*Sync` calls targeting guest paths.
   - Build `@dsh-browser/linux-runtime` (replacing `fs-sandbox`, `subprocess-local`, `sandbox-local`) alongside `just-bash`, and run GPT's acceptance test #1 (`010206`: UI session against a Git ext4 workspace, `ctx.fs` edit, `bash` edit, watcher delivery, stale-version rejection, turn-end diff).
3. **Layer 1 — Cutover**:
   - Apply minimal upstream patches for any sync call sites logged in Layer 0.3.
   - Swap Cordis rows to `@dsh-browser/linux-runtime` and delete `just-bash`, `src/worker/shell/*`, `src/worker/pty.ts`, `isomorphic-git`, `packPythonWheels()`, and `/_relay/git/*` in the same change.

## Key decisions

| Decision | Rationale |
|---|---|
| Strip SMP patch at build time via `vendor/unkernel/js/core/kpatch.ts` `withoutSmpPatch()` | Shaves 2.04 MiB off `unkernel.wasm` (12.10 → 10.06 MiB) and keeps `WebAssembly.compileStreaming()`. |
| Download & cache `alpine.erofs` by exact `unkernel` npm version in `node_modules/.cache/dsh-vm/` | Matches `packPythonWheels()` pattern and guarantees `.erofs` ABI matches the pinned kernel without checking binaries into Git. |
| Exclude `/distros/` and `Range` headers in `src/sw/sw.ts` | Prevents unhandled `cache.put()` rejections on `206 Partial Content` responses. |
| Bind-mount `/workspaces`, `/dsh/home/attachments`, `/tmp/dsh-guest` from `/data/*` on boot | Keeps `realpath` canonical (required by `workspaceRegistry` and `sandbox/src/roots.ts`, per `010206`). |

## Blockers

- None. Local commits are ahead of `origin/main` (intentionally unpushed per user instruction).

## Suggested next step

Review the upstream Cordis interface spec (`fs-sandbox`, `subprocess-local`, `sandbox-local`, `webworker-runtime/fs.ts`) and build Layer 0.2: the minimal guest `dsh-fsd` vsock daemon + host `fs-client.ts` with idle/busy latency benchmarks and Playwright verification.
