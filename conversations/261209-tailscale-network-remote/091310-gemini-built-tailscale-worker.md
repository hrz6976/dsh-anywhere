# Handoff Note — 091310 · gemini · built-tailscale-worker

## Inherited context

Continuing `conversations/261209-tailscale-network-remote/`. See prior note: `conversations/261209-tailscale-network-remote/091304-gemini-built-ts-wasm.md` (commit `a66225f`).
Phase 0 delivered `go/ts-wasm/` (tested with `go test -v -race ./...`), `scripts/build-ts-wasm.ts`, and the Go 1.27.4 WASM runtime pair `prebuilds/ts-wasm.wasm` + `prebuilds/wasm_exec.js`.

## Work done this session

- [x] Implemented `src/worker/tailscale/protocol.ts`: typed `MessagePort` RPC/event contract covering lifecycle, IndexedDB host registry, SSH (`sshConnect`, `sshExec`, `sshPing`, `sshOpenHttpSession`, `sshClose`, TOFU `hostKeyVerify`, check-mode `sshCheckUrl`), streaming HTTP (`httpFetch`/`httpAbort`), WebSocket (`wsOpen`/`wsSend`/`wsClose`), and raw TCP/UDP/DNS (`netLookup`, `netTcp*`, `netUdp*`).
- [x] Implemented `src/worker/tailscale/state-store.ts`: IndexedDB (`dsh-browser-tailscale-v1`) store decoupled from `OpfsVfs`, pre-hydrating `ipn_state` into a synchronous `Map` with serialized async write-through, invalidating TOFU pins on host/port change, keeping host credentials in Worker RAM by default (explicit `persist: true` opt-in), and full wipe on `clearAll()`.
- [x] Implemented `src/worker/tailscale/worker.ts`: Dedicated Worker hub supporting multiple attached `MessagePort`s (`tailscale-attach-port`), single-owner multi-tab coordination via `navigator.locks` (`dsh-browser-tailscale-node`), lazy `CacheStorage` fetch of paired `wasm_exec.<hash>.js` + `ts-wasm.<hash>.wasm` (evaluating `wasm_exec.js` via `new Function(...)()` for ESM Worker compatibility), auto-login on `NeedsLogin` with `authKey`, Exit Node restore on `Running`, and clean `resetState` teardown.
- [x] Implemented `src/worker/tailscale/client.ts`: `TailscaleWorkerClient` with streaming `ReadableStream<Uint8Array>` `fetch()` + `AbortSignal`, upstream-compatible `ConnectionWebSocket` factory (`createWebSocket`), and raw TCP/UDP/DNS methods.
- [x] Wired `tailscale-worker` bundle entry in `tsdown.config.ts`, `tailscale` manifest fields in `src/shared/protocol.ts`, and immutable R2 publishing in `scripts/pack-dist.ts`.
- [x] Added Vitest unit tests (`tests/unit/tailscale-state-store.test.ts`, `tests/unit/tailscale-client.test.ts`).
- [x] Verified: `npm run typecheck`, `npm run test:unit` (12/12 files, 48/48 tests pass), and `npm run build:bundles` (`dist/dsh-browser/tailscale-worker.js` = 15.21 kB / 5.00 kB gzip).

## Current state

| File | Change |
| --- | --- |
| `src/worker/tailscale/protocol.ts` | Shared `MessagePort` wire types & constants |
| `src/worker/tailscale/state-store.ts` | IndexedDB-backed sync-hydrated `TailscaleStateStore` |
| `src/worker/tailscale/worker.ts` | Dedicated Tailscale WASM Worker with `navigator.locks` & multi-port hub |
| `src/worker/tailscale/client.ts` | `TailscaleWorkerClient` (`fetch`, `createWebSocket`, SSH, raw TCP/UDP/DNS) |
| `src/shared/protocol.ts` | Added optional `tailscale` asset block to `DistroManifest` |
| `tsdown.config.ts` | Added `tailscale-worker` ESM bundle entry |
| `scripts/pack-dist.ts` | Publishes paired `prebuilds/ts-wasm.wasm` + `prebuilds/wasm_exec.js` to R2 keys & manifest, hashes `tailscale-worker.js` into `buildDigest` |
| `tests/unit/tailscale-state-store.test.ts`, `tests/unit/tailscale-client.test.ts` | 6 unit tests covering state store persistence/TOFU/secrets and worker client streaming fetch, `ConnectionWebSocket`, and raw TCP/UDP/DNS |

## Open tasks for the next agent

1. **Phase 2 (Stage A) — Port Host `fetch()` & `unkernel` VM Networking to Tailscale & Remove Wisp**:
   - Create `src/worker/tailscale-fetch.ts` replacing `src/worker/wisp-fetch.ts` (routing `*.ts.net`, `100.64.0.0/10`, `fd7a:115c:a1e0::/48`, and netmap MagicDNS via Tailscale Worker `fetch(0, ...)`; public CORS-blocked fetches only when `routeBrowserFetchThroughExitNode` is explicitly enabled).
   - Wire Tailscale `MessagePort` handoff into `src/worker/main.ts` (`ControlHandshake` / `setTailscalePort`).
   - Switch `unkernel` resolution to vendored `vendor/unkernel` with `patches/unkernel.patch` adding `{ kind: 'port', port: MessagePort, routes? }` `NetBackend` (`vendor/unkernel/js/core/net-port.ts`, `Transferable[]` widening, `fetchRoutes` support for `"port"`), and wire `src/worker/vm/boot.ts` to attach a fresh Tailscale Worker `MessagePort`.
   - Remove Wisp (`src/worker/wisp-fetch.ts`, `src/edge/wisp-server.mjs`, `container/wisp/`, `WispContainer` DO from `src/edge/worker.js` + `v2` `deleted_classes` migration in `wrangler.toml`, Wisp routes in `scripts/serve.mjs`, `epoxy.wasm` copy in `scripts/pack-dist.ts`, `__DSH_RELAY__`, `@mercuryworkshop/wisp-js`, `@mercuryworkshop/epoxy-tls`, and Wisp unit/container tests).
   - Run `npm run typecheck`, `npm run test:unit`, `npm run test:cloudflare`, write Phase 2 handoff note, and commit atomically.
2. **Phase 3 (Stage B) — Remote `dsh web` Backend over Tailscale SSH** (`src/remote/{types,bootstrap,ssh-link}.ts`, `src/page/{remote-transport,host-chrome}.ts`, `src/page/bootstrap.ts`).
3. **Phase 4 (Stage B) — Settings UI (`plugins/browser-workspace/src/client.tsx`) & E2E verification**.

## Key decisions

| Decision | Rationale |
| --- | --- |
| Evaluate `wasm_exec.js` via `new Function(source)()` | ES Module Workers (`type: 'module'`) do not expose `importScripts()`; Go's `wasm_exec.js` is a `"use strict"` IIFE writing to `globalThis.Go` |
| IndexedDB `dsh-browser-tailscale-v1` + `navigator.locks` | Avoids `OpfsVfs` `SyncAccessHandle` contention across workers, works in Remote Mode without booting `dsh-host`, and prevents multi-tab key/state corruption |
| `TailscaleWorkerClient.createWebSocket` matches `ConnectionWebSocket` | Directly plugs into upstream `@deepseek-ai/dsh-client-connection` without reimplementing `/api/remote.mux` |

## Blockers

- None. Note: pre-existing unstaged edits remain in `scripts/pack-dist.ts` lines 110–122 (and other unrelated files); only the Phase 1 hunks were staged.

## Suggested next step

Implement Phase 2: replace `src/worker/wisp-fetch.ts` with `src/worker/tailscale-fetch.ts`, patch `vendor/unkernel` for `MessagePort` `NetBackend`, wire `src/worker/vm/boot.ts`, remove Wisp/Epoxy edge and client code (adding Cloudflare DO `deleted_classes` `v2` migration in `wrangler.toml`), test, hand off, and commit.
