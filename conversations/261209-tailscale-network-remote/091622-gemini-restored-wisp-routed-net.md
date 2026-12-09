# Handoff Note — 091622 · gemini · restored-wisp-routed-net

## Inherited context

Following the code review (`091445-claude-reviewed-tailscale-remote.md`) and approved multi-outbound refactoring plan (`091553-claude-planned-outbound-refactor.md`), Phase A restores Wisp as the default public egress for both host `fetch` and the Linux VM, keeps Tailscale as an opt-in overlay / Exit Node layered on top without restarting the VM, and fixes the two high-priority Phase A bugs (VM losing networking after restart; `authKey` persisted to IndexedDB and broadcast in status).

## Work done this session (Refactor Phase A Complete)

- [x] **Restored Wisp gateway, edge worker, and fallback fetch** (from `da8e5d7^`):
  - Restored `src/worker/wisp-fetch.ts`, `tests/unit/wisp-fetch.test.ts`, `src/edge/wisp-server.{mjs,d.mts}`, `src/edge/worker.{js,d.ts}`, `container/wisp/*`, `scripts/serve.mjs`, `wrangler.toml` (removed `v2 deleted_classes`), `vitest.cloudflare.config.ts`, `tests/cloudflare/{worker,wisp-container}.test.ts`.
  - Restored `@mercuryworkshop/wisp-js`, `@mercuryworkshop/epoxy-tls`, `RELAY`/`__DSH_RELAY__` define in `tsdown.config.ts`, `epoxy.wasm` copy + digest in `scripts/pack-dist.ts`, `external` rule in `vitest.config.ts`, and `/_relay` bypass in `src/sw/sw.ts`.
- [x] **Layered Tailscale fetch overlay over Wisp** (`src/worker/tailscale-fetch.ts`, `src/worker/main.ts`):
  - `installWispFallbackFetch()` installs direct-first + Wisp fallback; `installTailscaleFetch(nativeFetch)` layers on top so `100.64.0.0/10`, `fd7a:115c:a1e0::/48`, and `*.ts.net` route through Tailscale while public traffic delegates to Wisp unless both an Exit Node and `routeBrowserFetchThroughExitNode` are enabled.
- [x] **Added `routedBackend` and runtime-attachable Tailscale overlay for the Linux VM**:
  - Added `src/worker/net/routed-backend.ts` (~85 lines) composing a public `egress` (`wispBackend`) with pluggable `Overlay`s on `unkernel`'s `NetBackend` contract, keeping Wisp's synthetic `198.18.0.0/15` bound to `egress` even when an Exit Node activates.
  - Updated `src/worker/vm/unkernel-worker.ts` with `dsh-routed` backend (`wispBackend` + `tailscaleOverlay`, wrapped by `fetchRoutes`) and dynamic `dsh-tailscale-port` handling without restarting the VM.
  - Updated `src/worker/vm/boot.ts` to hold `TailscaleWorkerClient` and call `createPort()` on every VM boot (fixing P0 #2 where the VM lost networking after its first restart), pushing a fresh port immediately to any already-running kernel worker.
- [x] **Cleaned up Tailscale Worker protocol & secrets** (`src/worker/tailscale/{protocol,worker,client}.ts`, `src/remote/ssh-link.ts`, `src/page/{bootstrap,control}.ts`, `src/shared/protocol.ts`):
  - Added `createPort` RPC on `tailscale-worker` so `dsh-host` and `unkernel-worker` share one `TailscaleWorkerClient` handoff without juggling two ports in `ControlHandshake`.
  - Removed `authKey` from persisted `TailscaleNodeConfig` and moved it to one-shot `TailscaleStartOptions` (fixing P0 #4 so auth keys are never stored in IndexedDB or broadcast in `TailscaleStatus`).
  - Deduplicated `createTailscaleApi` in `src/page/bootstrap.ts`.
- [x] **Restored Wisp Proxy settings row** in `plugins/browser-workspace/src/client.tsx` (`NetworkGroup` renders both `WispProxyRow` in Local Mode and `TailscaleNetworkRows`).
- [x] **Verification**:
  - `npm run typecheck` — PASS
  - `npm run build` — PASS
  - `npm run test:unit` — PASS (18/18 files, 68/68 tests, including `routed-backend.test.ts`, `tailscale-fetch.test.ts`, `wisp-fetch.test.ts`)
  - `npm run test:cloudflare` — PASS (2/2 files, 6/6 tests including `wisp-container.test.ts`)
  - `npx playwright test tests/tailscale-remote.spec.ts --project=chrome` — PASS
  - `npx playwright test tests/e2e.spec.ts --project=chrome -g wispAutoFallback` — PASS
  - Note on `tests/vm-net.spec.ts` (`@network`): verified `routedBackend` → `wispBackend` forwarded `CONNECT example.com:443` to `/_relay/wisp/`; on this macOS host, system DNS resolves `example.com` to TUN fake-IP `198.18.1.123` which Wisp's SSRF filter (`allow_private_ips: false`) intentionally rejects.

## Current state

| File | Change |
| --- | --- |
| `src/worker/net/routed-backend.ts` | New `routedBackend({ egress, overlays })` + `unreachableBackend` over `unkernel` `NetBackend` |
| `tests/unit/routed-backend.test.ts` | Unit tests for overlay/egress/exit-node/synthetic-IP routing |
| `src/worker/vm/{unkernel-worker,boot}.ts` | `dsh-routed` backend + per-boot `createPort()` handoff (no VM restart on Tailscale attach) |
| `src/worker/tailscale-fetch.ts` | Tailscale overlay layered over Wisp `fetch` |
| `src/worker/tailscale/{protocol,worker,client}.ts` | `createPort` RPC + one-shot `TailscaleStartOptions.authKey` |
| `src/worker/wisp-fetch.ts`, `src/edge/*`, `container/wisp/*`, `wrangler.toml`, `scripts/serve.mjs` | Restored Wisp gateway, fallback fetch, and Cloudflare Container tests |
| `src/worker/main.ts`, `src/page/{bootstrap,control}.ts`, `src/shared/protocol.ts`, `src/sw/sw.ts` | Restored Wisp network config + `/_relay` bypass + single `tailscalePort` handoff |
| `plugins/browser-workspace/src/client.tsx` | Restored `WispProxyRow` alongside `TailscaleNetworkRows` |

## Open tasks for the next agent

1. **Phase B**: Extract `go/remote-core/`, build `go/ssh/` backed by a JS `NetBackend` dial bridge, strip SSH/pinned-HTTP/WS from `go/ts-wasm/`, compress both WASMs like other prebuilds, add Dedicated Remote SSH Worker (`src/worker/remote/`), and fix remaining P0/P1 review items (single WS writer goroutine, `waitForTailscaleRunning` race, host-key prompt timeout, bootstrap `doneMarker`).
2. **Phase C**: Move remote host CRUD to page-side IndexedDB (`src/remote/host-store.ts`), add `transport: 'wisp' | 'tailscale'` to `RemoteHostConfig` and UI, make Remote Mode over Wisp avoid spawning `tailscale-worker`, fix `/__remote_asset__/` scope prefixing, and add an end-to-end Remote Mode happy-path test.
