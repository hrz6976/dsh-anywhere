# Handoff Note — 091414 · gemini · built-remote-ssh-backend

## Inherited context

Continuing `conversations/261209-tailscale-network-remote/`. Prior notes:
- `conversations/261209-tailscale-network-remote/091304-gemini-built-ts-wasm.md` (Phase 0, commit `a66225f`)
- `conversations/261209-tailscale-network-remote/091310-gemini-built-tailscale-worker.md` (Phase 1, commit `20a1fd6`)
- `conversations/261209-tailscale-network-remote/091405-gemini-ported-netstack-tailscale.md` (Phase 2, commit `da8e5d7`)

## Work done this session (Stage B — Phase 3 Complete)

- [x] Implemented `src/remote/types.ts`: `ActiveHostRef` (`local` | `remote:<id>`), `readActiveHostRef` (with `?host=local` emergency escape hatch), `writeActiveHostRef`, `RemoteDshEndpoint`, and `RemoteLinkStatus`.
- [x] Implemented `src/remote/bootstrap.ts`: TypeScript port of `vendor/dsh-go/app/lib/remote/ssh/remote_bootstrap.dart` using `~/.dsh-app-remote/` (`web.pid`, `web.st` start-time anti-PID-reuse check, `web.cmd`, `web.log`), `DSHAPP_DONE_<nonce>` EXIT trap wrapper, PATH search, `SharedInstanceConflictError` safety guard, and explicit `forceRestart` / `stop()`.
- [x] Implemented `src/remote/ssh-link.ts`: `SshHostLink` lifecycle & recovery state machine (`idle` → `tailscaleStarting` → `connecting` → `startDsh` → `login` → `connected` / `reconnecting` / `failed`), `managed` & `attachOnly` modes, 15s `sshPing` watchdog (2 misses → reconnect), exponential backoff `1s → 30s` (max 8 attempts), `kick()` on `online`/`visibilitychange`, seamless `session-rebound` vs `endpoint-changed`, and explicit `restartManaged()`.
- [x] Implemented `src/page/host-chrome.ts`: zero-dependency outside-Cordis status banner & modal overlay (interactive Tailscale auth URL, Tailscale SSH check-mode banner URL, OpenSSH TOFU host-key confirmation dialog, Retry / Restart Managed DSH / Switch to Local buttons).
- [x] Implemented `src/page/remote-transport.ts`:
  - Installs `window.__DSH_TRANSPORT__` (`fetch`, `createWebSocket` forwarding `pathname + search` onto `TailscaleWorkerClient.createWebSocket`, `loadBundle`, `resolveAsset`, `ownsHost: true`) and `window.__DSH_FILE_UPLOAD__`, plus patches same-origin `/api/*` `window.fetch`.
  - Replays remote `GET /` `<style>`, inline `<script>`, and `<script src="plugins/...">` rows while skipping remote Vite `type="module"` shell and `READY_MARKUP`.
  - Leaves remote `window.__DSH_BOOT__` untouched; registers static `dist/dsh-browser/browser-workspace.js` via wrapped `modules.entries.start` → `loader.create` so `client-hmr`'s `entries.sync` never unmounts it.
  - Answers Service Worker `/__remote_asset__/*` requests over `MessageChannel`.
- [x] Updated `src/page/boot-progress.ts` (`trackRemoteBoot`), `src/page/bootstrap.ts` (Remote Mode spawns ONLY `tailscale-worker.js`, skipping `dsh-host` Worker, VFS download, and `unkernel` Linux VM completely), `src/sw/sw.ts` (`/__remote_asset__/*` pre-`cacheFirst` proxy + excluding `ts-wasm`/`wasm_exec`), and `scripts/pack-dist.ts` (copies `plugins/browser-workspace/lib/client.js` → `dist/dsh-browser/browser-workspace.js`).
- [x] Added unit tests `tests/unit/remote-bootstrap.test.ts` (including live local `/bin/sh` start/reuse/stop test), `tests/unit/ssh-link.test.ts`, and `tests/unit/remote-transport.test.ts`.
- [x] Verified: `npm run typecheck`, `npm run build`, `npm run test:unit` (16/16 files, 58/58 tests pass), and `npm run test:cloudflare` (1/1 file, 2/2 tests pass).

## Current state

| File | Change |
| --- | --- |
| `src/remote/types.ts` | `ActiveHostRef`, `?host=local` escape hatch, `RemoteDshEndpoint`, `RemoteLinkStatus` |
| `src/remote/bootstrap.ts` | POSIX `RemoteDshBootstrap` ported from `dsh-go` (`~/.dsh-app-remote/`) |
| `src/remote/ssh-link.ts` | SSH connection, keepalive watchdog, backoff & reconnect state machine |
| `src/page/host-chrome.ts` | Outside-Cordis recovery banner, TOFU & auth/check-mode modals |
| `src/page/remote-transport.ts` | `ClientTransportHooks` bridge, remote `GET /` HTML replay, safe `loader.create` plugin hook |
| `src/page/boot-progress.ts`, `src/page/bootstrap.ts` | Remote Mode boot path skipping local `dsh-host` Worker & `unkernel` VM |
| `src/sw/sw.ts`, `scripts/pack-dist.ts` | `/__remote_asset__/*` SW proxy & static `dist/dsh-browser/browser-workspace.js` |
| `tests/unit/remote-bootstrap.test.ts`, `ssh-link.test.ts`, `remote-transport.test.ts` | 9 new unit tests |

## Open tasks for the next agent

1. **Phase 4 — Remote Hosts Settings UI (`plugins/browser-workspace/src/client.tsx`) & Final Verification**:
   - Split `export const inject` in `plugins/browser-workspace/src/client.tsx` so only `slots` is required at top level and local-only services (`contextMenus`, `sessions`, `workspaces`) are registered conditionally via `ctx.inject(...)` only in Local Mode (`hostMode !== 'remote'`).
   - Hide local-storage-only rows (`ImportRow`, `ExportRow`, `BrowserDataRow`, `directory-transfer` context menu, `UnsupportedBrowserModal` JSPI warning) when in Remote Mode (`hostMode === 'remote'`).
   - Add **Settings → General → Remote Hosts** (`order: 42`):
     - Active Host indicator & 1-click switch between `Local (Browser Sandbox)` and any saved Remote Host.
     - Tailnet Peers quick-add list from `status.netMap.peers` (highlighting `Tailscale SSH` peers).
     - Add / Edit Remote Host modal (Label, Host/IP, Port, Username, Mode `Managed dsh web` / `Attach only`, Auth `Tailscale SSH` / `Password` / `Private Key`, optional persist-secret opt-in, Launch Command / Remote Port, recorded SSH host-key SHA-256 fingerprint display for auditability, and explicit Restart Managed DSH button).
   - Run full verification (`npm run typecheck`, `npm run build`, `go test -race ./...`, `npm run test:unit`, `npm run test:cloudflare`, and Playwright E2E check for local boot + remote-mode boot recovery / `?host=local`), write final handoff note, and commit atomically.

## Key decisions

| Decision | Rationale |
| --- | --- |
| Wrap `modules.entries.start` → `loader.create` instead of mutating remote `__DSH_BOOT__` | Avoids `parseBootManifest()` `batches` validation failure and prevents `client-hmr` `entries.sync` from unmounting `@dsh-browser/browser-workspace` |
| Share `~/.dsh-app-remote/` layout with `dsh-go` | A single remote machine's managed `dsh web` instance can be seamlessly shared and reused across both `dsh-go` (mobile) and `dsh-browser` (web) |
| Outside-Cordis `src/page/host-chrome.ts` + `?host=local` | Guarantees the user can always recover or switch back to Local even if a remote host crashes or has Cordis version skew |

## Blockers

- None.

## Suggested next step

Implement Phase 4 in `plugins/browser-workspace/src/client.tsx` (Remote Hosts Settings UI + conditional local-only `ctx.inject`), run full verification (Go + Vitest + Cloudflare + Playwright smoke), write the final handoff note, and commit atomically.
