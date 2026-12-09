# Handoff Note — 091636 · gemini · extracted-ssh-wasm-worker

## Inherited context

Following Phase A (`0d495d0`, `091622-gemini-restored-wisp-routed-net.md`) and the approved refactoring plan (`091553-claude-planned-outbound-refactor.md`), Phase B extracts a single transport-neutral Go SSH + loopback HTTP/WebSocket stack behind a JS `NetBackend` dial bridge, moves SSH/WebSocket out of `ts-wasm` into a dedicated `remote-worker.js`, compresses both Go WASM prebuilds (`.wasm.gz`), bundles `wasm_exec.js` directly into both workers, and fixes the Phase B P0/P1 review items.

## Work done this session (Refactor Phase B Complete)

- [x] **Extracted pure-Go `go/remote-core/`** (zero `tailscale.com`, zero `syscall/js`):
  - Moved `HTTPSession`, `DialSSH`, `SSHConn`, and their tests into `go/remote-core/{http,ssh}.go` with an injected `IsTailscaleRemote` guard (defaulting to standard `netip` check for `100.64.0.0/10` and `fd7a:115c:a1e0::/48` on port 22).
  - **Fixed P0 #1 (WebSocket frame ordering)**: introduced `WSConn` with a single FIFO writer goroutine reading from a buffered channel (`Send` + `CloseWithCode`), verified by `TestWSConn_PreservesStrictFIFOOrdering` (200 sequential frames under `go test -race`).
- [x] **Created standalone `go/ssh/` WASM runtime** (`prebuilds/ssh-wasm.wasm.gz`):
  - Implemented `StreamConn` (`go/ssh/conn_core.go` + `conn_core_test.go`) adapting JS `NetConnection` callbacks to `net.Conn` with `SetDeadline`/`SetReadDeadline` timers and `pause`/`resume` backpressure hysteresis (256 KiB high / 64 KiB low).
  - Implemented JS dial bridge (`js_dial.go`) and runtime exports (`runtime_js.go`, `main_js.go`) for `sshConnect`, `sshExec`, `sshPing`, `sshOpenHttpSession`, `sshClose`, `fetch`, `openWebSocket`, and `close`.
- [x] **Stripped SSH, pinned HTTP sessions, WebSocket, and direct `cookiejar` from `go/ts-wasm/`**:
  - `go/ts-wasm/` now exposes only Tailscale node lifecycle (`start`, `login`, `logout`, `setPrefs`, `close`), stateless direct `fetch` (no shared `cookiejar`, review #25), `lookup`, `dialTcp`, and `dialUdp`.
- [x] **Compressed both WASM prebuilds & bundled `wasm_exec.js`**:
  - Added `scripts/go-wasm-build.ts`, updated `scripts/build-ts-wasm.ts`, added `scripts/build-ssh-wasm.ts` (`npm run prebuilds:ssh`).
  - Replaced raw 29.01 MiB `prebuilds/ts-wasm.wasm` with compressed `prebuilds/ts-wasm.wasm.gz` (**6.26 MiB** gz / 26.84 MiB raw) and `prebuilds/ssh-wasm.wasm.gz` (**3.27 MiB** gz / 12.76 MiB raw) — **9.53 MiB total** instead of 29 MiB.
  - Added `src/worker/go-wasm.ts` bundling `prebuilds/wasm_exec.js` directly (eliminating `new Function` / `unsafe-eval`, review #21) and stream-decompressing `.wasm.gz` straight into `WebAssembly.instantiateStreaming` via `DecompressionStream('gzip')`.
  - Updated `scripts/pack-dist.ts` to publish both `.wasm.gz` files to R2 and hard-fail if missing (review #22), plus added `remote-worker.js` to `tsdown.config.ts`, `buildDigest`, and `src/sw/sw.ts`.
- [x] **Added Dedicated Remote SSH Worker** (`src/worker/remote/{protocol,worker,client}.ts`):
  - Hosts `ssh-wasm.wasm.gz` with per-transport `NetBackend` slots (`wispBackend` for `'wisp'`, `createTailscaleNetBackend` over an attached Tailscale `MessagePort` for `'tailscale'`, resolving MagicDNS names to real tailnet IPs before dialing).
  - **Fixed P1 #10**: 120s timeout on `pendingHostKeys` so unanswered TOFU prompts reject cleanly.
- [x] **Switched `SshHostLink`, `remote-transport.ts`, `host-chrome.ts`, and `bootstrap.ts` to `RemoteSshWorkerClient`**:
  - **Fixed P1 #9**: `SshHostLink.waitForTailscaleRunning` subscribes before checking `getStatus()` and enforces a 120s timeout.
  - **Fixed P1 #11**: removed dead `doneMarker`/`DSHAPP_DONE` wrapper in `src/remote/bootstrap.ts`.
  - **Fixed P1 #13**: `kick()` retries from `'failed'`, reconnect attempts suppress transient `'failed'` banner flicker, and `?host=local` clears `ACTIVE_HOST_STORAGE_KEY`.
- [x] **Verification**:
  - `(cd go/remote-core && go test -race ./...)` — PASS (6/6 tests)
  - `(cd go/ssh && go test -race ./...)` — PASS (2/2 tests)
  - `(cd go/ts-wasm && go test -race ./...)` — PASS
  - `npm run typecheck` — PASS
  - `npm run build` — PASS (`tailscale-worker.js` 19.14 kB gz, `remote-worker.js` 22.16 kB gz)
  - `npm run test:unit` — PASS (18/18 files, 68/68 tests)
  - `npm run test:cloudflare` — PASS (2/2 files, 6/6 tests)
  - `npx playwright test tests/tailscale-remote.spec.ts --project=chrome` — PASS

## Current state

| File | Change |
| --- | --- |
| `go/remote-core/*` | Pure-Go SSH + pinned loopback HTTP + FIFO-writing `WSConn` with `-race` tests |
| `go/ssh/*` | Standalone Go SSH WASM runtime over JS `NetConnection` duplex bridge with `StreamConn` tests |
| `go/ts-wasm/*` | Stripped SSH/WS/pinned-HTTP/cookiejar; direct Tailscale node + fetch + TCP/UDP/DNS only |
| `prebuilds/{ts-wasm,ssh-wasm}.wasm.gz` | Compressed prebuilds (6.26 MiB + 3.27 MiB); removed raw 29 MiB `prebuilds/ts-wasm.wasm` |
| `scripts/{go-wasm-build,build-ts-wasm,build-ssh-wasm,pack-dist}.ts` | Shared `.wasm.gz` builder, hard-fail R2 publishing, `remote-worker.js` build digest |
| `src/worker/go-wasm.ts` | Shared Go WASM streaming gzip loader bundling `prebuilds/wasm_exec.js` |
| `src/worker/remote/{protocol,worker,client}.ts` | Dedicated Remote SSH Worker & client supporting `'wisp'` and `'tailscale'` `NetBackend`s |
| `src/worker/tailscale/{protocol,worker,client}.ts`, `src/worker/tailscale-fetch.ts` | Stripped SSH/WS/sessionId; switched to `loadGoWasm` |
| `src/remote/{types,bootstrap,ssh-link}.ts`, `src/page/{host-chrome,remote-transport,bootstrap}.ts` | Wired to `RemoteSshWorkerClient`; fixed P1 #9, #10, #11, #13 |

## Open tasks for the next agent

1. **Phase C**: Move remote host CRUD and secrets out of `tailscale/state-store.ts` into page-side `src/remote/host-store.ts` (`dsh-browser-remote-v1`, no backward compat needed), add `transport: 'wisp' | 'tailscale'` (plus optional `wispUrl`) to `RemoteHostConfig` and Settings UI, ensure Remote Mode over Wisp never spawns `tailscale-worker.js`, fix `/__remote_asset__/` base-path scoping (review #8), and add a full Remote Mode over Wisp end-to-end Playwright happy-path test (review #7).
