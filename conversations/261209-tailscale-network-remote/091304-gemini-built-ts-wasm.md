# Handoff Note — 091304 · gemini · built-ts-wasm

## Inherited context

New thread (`conversations/261209-tailscale-network-remote/`) created for porting `dsh-browser`'s network stack from Wisp to a custom Tailscale Go WASM Worker and layering `dsh-go`-style remote `dsh web` backends over Tailscale SSH.

Key locked-in decisions from planning and adversarial review (including Claude Code review):
- **Two-stage layered rollout**:
  - **Stage A (Phases 0–2)**: Custom Tailscale Go WASM module (`go/ts-wasm/`) → Dedicated Tailscale Worker with IndexedDB `StateStore` + `navigator.locks` single-owner coordination → Port Host Worker `fetch()` and `unkernel` VM networking (`MessagePort` `NetBackend`) to Tailscale, then remove Wisp outright (no hybrid fallback per `AGENTS.md`).
  - **Stage B (Phases 3–4)**: `dsh-go`-style Remote Server Backends (`managed` and `attachOnly` loopback `dsh web` over Tailscale SSH `direct-tcpip`), skipping both the local `dsh-host` Worker and `unkernel` Alpine Linux VM.
- **No `vendor/tailscale` patches required** (validated in Phase 0 Step 0 build spike on stock Go 1.27.4).
- **Pure-Go `github.com/gorilla/websocket`** (not `coder/websocket`, which delegates to browser `WebSocket` on `GOOS=js` and ignores `DialContext`/headers) + blank import `_ "golang.org/x/crypto/x509roots/fallback"` (Go `crypto/x509.loadSystemRoots` returns an empty pool on `GOOS=js`).
- **Existing unstaged edits in repo**: The working tree had pre-existing unstaged changes (`package.json`, `patches/deepseek-harness.patch`, `prebuilds/*`, `scripts/build-alpine-erofs.ts`, `scripts/pack-dist.ts`, `src/worker/main.ts`, `tests/e2e.spec.ts`, `conversations/261202-host-owned-filesystem/*`). All commits in this thread must stage ONLY files belonging to each phase explicitly.

## Work done this session

- [x] Phase 0 Step 0 compile spike: verified `GOOS=js GOARCH=wasm` builds `ipnlocal` + `wgengine` + `netstack` + `tsdial` + `gorilla/websocket` + `x/crypto/ssh` + `x509roots/fallback` cleanly against `vendor/tailscale` with stock Go 1.27.4 and zero upstream patches.
- [x] Implemented `go/ts-wasm/` core pure-Go packages (`http_core.go`, `ssh_core.go`, `netmap_core.go`) and `js && wasm` bridge (`main_js.go`, `jsutil_js.go`, `node_js.go`, `http_js.go`, `ssh_js.go`, `dial_js.go`, `cmd/printtags/main.go`).
- [x] Added pure-Go unit tests (`http_core_test.go`, `ssh_core_test.go`) covering pinned loopback `/?token=` cookie exchange, `Host` enforcement, `Origin`/`Sec-Fetch-*` stripping, cross-host redirect rejection, `gorilla/websocket` `/api/remote.mux` + teardown on `Close()`, SSH password/key/TOFU/reject/mismatch, Tailscale SSH non-tailnet IP refusal, check-mode banner URL extraction, `Exec`, and `Ping`.
- [x] Added `scripts/build-ts-wasm.ts` producing the toolchain-paired `prebuilds/ts-wasm.wasm` (29.01 MiB raw) and `prebuilds/wasm_exec.js`.
- [x] Verified: `go test -v -race ./...` (5/5 pass), `npx tsx scripts/build-ts-wasm.ts`, live Node WebAssembly instantiation smoke test (`__tsWasmCreateNode` + all 15 methods + `close()`), and `npm run typecheck`.

## Current state

| File | Change |
| --- | --- |
| `go/ts-wasm/go.mod`, `go/ts-wasm/go.sum` | Go 1.27.4 module replacing `tailscale.com => ../../vendor/tailscale` |
| `go/ts-wasm/cmd/printtags/main.go` | Emits `featuretags.MinTags("c2n","dns","health","ipnbus","netstack","useexitnode")` |
| `go/ts-wasm/http_core.go` | Direct & SSH-pinned loopback `HTTPSession` (`net/http` + `cookiejar` + `gorilla/websocket`) |
| `go/ts-wasm/ssh_core.go` | `DialSSH` (Tailscale SSH + OpenSSH password/key + TOFU + check-mode banner + `Exec`/`Ping`/`DialContext`) |
| `go/ts-wasm/netmap_core.go` | `BuildNetMapSnapshot` with `tailscaleSSHEnabled`, `exitNodeOption` (`tsaddr.ContainsExitRoutes`), `exitNodeActive` |
| `go/ts-wasm/main_js.go`, `jsutil_js.go`, `node_js.go`, `http_js.go`, `ssh_js.go`, `dial_js.go` | `js/wasm` bridge with `x509roots/fallback`, `WatchNotifications(NotifyInitialState\|NotifyPeerChanges)`, `UserDialPlan` DNS lookup, TCP/UDP dialers, leak-free `js.Func` cleanup |
| `go/ts-wasm/http_core_test.go`, `ssh_core_test.go` | Native Go unit tests (`go test -v -race ./...`) |
| `scripts/build-ts-wasm.ts` | Builds paired `prebuilds/ts-wasm.wasm` + `prebuilds/wasm_exec.js` |
| `prebuilds/ts-wasm.wasm`, `prebuilds/wasm_exec.js` | Built Go 1.27.4 WASM runtime pair |

## Open tasks for the next agent

1. **Phase 1 — Dedicated Tailscale Worker & State Layer**:
   - Create `src/worker/tailscale/protocol.ts`, `state-store.ts` (IndexedDB `dsh-browser-tailscale-v1` + sync hydration map + RAM-default credential policy), `worker.ts` (Dedicated Worker acquiring `navigator.locks` `'dsh-browser-tailscale-node'`, lazy-loading paired `wasm_exec.js` + `ts-wasm.wasm` via `CacheStorage`, supporting multiple attached `MessagePort`s), and `client.ts` (`TailscaleWorkerClient` with streaming `ReadableStream` fetch + `ConnectionWebSocket` factory).
   - Wire `tailscale-worker.js` bundle entry into `tsdown.config.ts`, `tailscale` asset entries into `DistroManifest` (`src/shared/protocol.ts`) and `scripts/pack-dist.ts` / `scripts/upload-r2.mjs`.
   - Add Vitest unit tests (`tests/unit/tailscale-worker.test.ts` / `tailscale-state-store.test.ts`), verify, write handoff, and commit atomically.
2. **Phase 2 (Stage A) — Port Host `fetch()` & `unkernel` VM Networking to Tailscale & Remove Wisp**.
3. **Phase 3 (Stage B) — Remote `dsh web` Backend over Tailscale SSH (`src/remote/types.ts`, `bootstrap.ts`, `ssh-link.ts`, `src/page/remote-transport.ts`, `host-chrome.ts`)**.
4. **Phase 4 (Stage B) — Settings UI (`plugins/browser-workspace/src/client.tsx`) & E2E verification**.

## Key decisions

| Decision | Rationale |
| --- | --- |
| Separate `*_core.go` from `*_js.go` | Enables fast native `go test -race ./...` against real local HTTP/WS/SSH servers while `GOOS=js GOARCH=wasm` links the exact same core |
| `github.com/gorilla/websocket` over `coder/websocket` | `coder/websocket` uses browser `new WebSocket` on `GOOS=js` and ignores `DialContext`/`Host`/`Cookie`; `gorilla/websocket` is pure Go and already in `vendor/tailscale/go.mod` |
| `_ "golang.org/x/crypto/x509roots/fallback"` | Go's `crypto/x509.loadSystemRoots` returns an empty pool on `GOOS=js` |
| `lb.WatchNotifications(..., NotifyInitialState\|NotifyPeerChanges)` | `SetNotifyCallback` passes mask `0` and drops peer/exit-node updates |
| `dialer.UserDialPlan` for `lookup(name)` | Exported API covering both MagicDNS and exit-node DoH with zero `vendor/tailscale` patches |

## Blockers

- `wasm-opt` is not installed on PATH in this environment (`scripts/build-ts-wasm.ts` logs a warning and skips optimization cleanly; binary is 29.01 MiB raw / ~6.5 MiB gzip-9 without `wasm-opt`).

## Suggested next step

Implement Phase 1 (`src/worker/tailscale/{protocol,state-store,worker,client}.ts`, `tsdown.config.ts` entry, and Vitest unit tests), verify `npm run typecheck && npm run test:unit`, write the Phase 1 handoff note, and commit atomically.
