# Handoff Note — 091646 · gemini · completed-wisp-ssh-e2e

## Inherited context

Completing the 3-phase multi-outbound refactor (`091553-claude-planned-outbound-refactor.md`) after Phase A (`0d495d0`) and Phase B (`1d47ca2`). Phase C moves remote host storage out of the Tailscale Worker into a transport-neutral page-side IndexedDB store, adds first-class `'wisp' | 'tailscale'` transport selection to Remote Hosts UI and Remote Mode boot, renames `prebuilds/ssh-wasm.wasm.gz` → `prebuilds/ssh.wasm.gz`, fixes `/__remote_asset__/` base-path scoping, and ships a full live Chrome end-to-end Remote Mode happy-path test over Wisp + OpenSSH (which also uncovered and fixed a real `ssh.tcpChan` deadline bug breaking WebSockets over SSH `direct-tcpip`).

## Work done this session (Refactor Phase C Complete)

- [x] **Created transport-neutral page-side `RemoteHostStore`** (`src/remote/host-store.ts`, `dsh-browser-remote-v1`):
  - Consolidated `RemoteTransportKind`, `RemoteAuthMethod`, `RemoteDshMode`, `RemoteHostConfig` (adding `transport: 'wisp' | 'tailscale'` and optional `wispUrl?: string`), and `RemoteHostSecret` in `src/remote/types.ts`.
  - Ephemeral secrets (`persist = false`) live in `sessionStorage` so they survive the same-tab reload on Connect while disappearing when the tab closes; persisted secrets (`persist = true`) live in IndexedDB `secrets`.
  - Invalidates TOFU host-key pins whenever `host`, `port`, or `transport` changes, and rejects `authMethod: 'tailscale'` when `transport !== 'tailscale'`.
  - Removed host CRUD and secrets stores from `src/worker/tailscale/{protocol,state-store,worker,client}.ts`.
  - Added unit tests in `tests/unit/host-store.test.ts` and updated `tests/unit/tailscale-state-store.test.ts`.
- [x] **Updated Remote Mode boot & Settings UI** (`src/page/bootstrap.ts`, `plugins/browser-workspace/src/client.tsx`):
  - `remoteHosts` API reads/writes `RemoteHostStore` directly without ever spawning `tailscale-worker.js`.
  - Remote Mode always spawns `remote-worker.js` and spawns `tailscale-worker.js` **only** when `target.transport === 'tailscale'`.
  - Added `onLinkStatus` subscription to `remoteHosts` API so Settings UI stays live.
  - Updated **Settings → General → Remote Hosts**: added Transport selector (`Wisp` default for manual hosts; `Tailscale` default for Tailnet peer quick-add), optional custom Wisp URL override, gated `Tailscale SSH` auth strictly on `transport === 'tailscale'`, and disabled deleting the currently active remote host.
- [x] **Fixed review #8 (`/__remote_asset__/` sub-path scoping)**:
  - Scoped `__remote_asset__/` against `new URL('./', document.baseURI).pathname` in `src/page/remote-transport.ts` and `new URL(sw.registration.scope).pathname` in `src/sw/sw.ts`.
- [x] **Renamed `prebuilds/ssh-wasm.wasm.gz` → `prebuilds/ssh.wasm.gz`**:
  - Updated `scripts/build-ssh-wasm.ts`, `scripts/pack-dist.ts`, `src/sw/sw.ts`, `src/worker/remote/worker.ts`, and `tests/tailscale-remote.spec.ts`.
- [x] **Fixed real SSH `direct-tcpip` WebSocket bug uncovered by E2E** (`go/remote-core/ssh.go`, `ssh_test.go`, rebuilt `prebuilds/ssh.wasm.gz`):
  - `golang.org/x/crypto/ssh`'s `tcpChanConn.SetDeadline` returns `"ssh: tcpChan: deadline not supported"`, which caused `gorilla/websocket`'s `DialContext` handshake to fail immediately over real SSH tunnels.
  - Wrapped `c.Client.Dial` in `sshChanConn` with no-op `Set*Deadline` methods (handshake/dial cancellation remains enforced via `ctx` and `Close()`), and added `TestDialSSH_WebSocketOverDirectTCPIP` in `go/remote-core/ssh_test.go`.
- [x] **Added full Remote Mode over Wisp end-to-end Playwright test (review #7)**:
  - Added `go/remote-core/cmd/mock-remote-host/main.go` (real Go OpenSSH server + loopback `dsh web` mock enforcing `Host` and rejecting `Origin`/`Sec-Fetch-*`, with `/?token=` cookie exchange, `GET /` HTML injection, `POST /api/echo`, and `WS /api/remote.mux`).
  - Expanded `tests/tailscale-remote.spec.ts` to verify in live Chromium: `RemoteHostStore` CRUD without spawning Tailscale; full Remote Mode boot over Wisp + `ssh.<hash>.wasm.gz` (`DecompressionStream('gzip')` + `instantiateStreaming`), interactive TOFU modal acceptance + pin persistence, `RemoteDshBootstrap` exec, cookie-authenticated HTTP fetch, 20-frame strict FIFO `/api/remote.mux` WebSocket round-trip, `@dsh-browser/browser-workspace` mounting via `loader.create`, and zero requests to `worker.js`, `tailscale-worker.js`, or `vfs-image.*.tar.gz`.
- [x] **Verification**:
  - `(cd go/remote-core && go test -race ./...)` — PASS (7/7 tests)
  - `(cd go/ssh && go test -race ./...)` — PASS (2/2 tests)
  - `(cd go/ts-wasm && go test -race ./...)` — PASS
  - `npm run typecheck` — PASS
  - `npm run build` — PASS
  - `npm run test:unit` — PASS (19/19 files, 69/69 tests)
  - `npm run test:cloudflare` — PASS (2/2 files, 6/6 tests)
  - `npx playwright test tests/tailscale-remote.spec.ts --project=chrome` — PASS (2/2 in 2.9s)
  - `npx playwright test tests/e2e.spec.ts --project=chrome -g wispAutoFallback` — PASS (25.2s)

## Current state

| File | Change |
| --- | --- |
| `src/remote/{types,host-store,ssh-link}.ts` | Transport-neutral `RemoteHostStore` (`dsh-browser-remote-v1`) + `transport: 'wisp' \| 'tailscale'` |
| `src/worker/tailscale/{protocol,state-store,worker,client}.ts` | Removed remote host & secret stores from Tailscale Worker |
| `src/page/{bootstrap,remote-transport}.ts`, `src/sw/sw.ts` | Per-transport worker spawning (zero Tailscale for Wisp hosts), live `onLinkStatus`, base-path scoped `__remote_asset__/` |
| `plugins/browser-workspace/src/client.tsx` | Transport selector, Wisp URL override, gated Tailscale SSH auth, active-host delete guard, live link status |
| `go/remote-core/ssh.go`, `ssh_test.go`, `prebuilds/ssh.wasm.gz` | `sshChanConn` deadline fix for `gorilla/websocket` over SSH `direct-tcpip` + renamed `ssh.wasm.gz` |
| `go/remote-core/cmd/mock-remote-host/main.go`, `tests/tailscale-remote.spec.ts`, `tests/unit/host-store.test.ts` | Full Remote Mode over Wisp Chrome E2E happy-path test + host store unit tests |

## Open tasks for the next agent

- All three refactoring phases (A, B, C) are complete, verified, and committed atomically.
- Optional future improvements (deferred by design): `wasm-opt` binary size pass on CI, Remote Mode separate-origin isolation when security hardening is prioritized, and plugging in additional overlays (e.g. EasyTier) as one more `NetBackend` in `routedBackend` / `remote-worker`.
