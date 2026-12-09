# Handoff Note — 092031 · gemini · integrated-easytier-backend

## Inherited context

Read [202000-claude-planned-easytier-backend.md](202000-claude-planned-easytier-backend.md) and [AGENTS.md](../../../AGENTS.md).
The prior note posed an architecture spike (A: browser-hosted WASM core vs B: VM binary vs C: proxy URL). Inspecting upstream `EasyTier/EasyTier` showed that upstream already ships an official `wasm32-wasip1` browser core (`easytier-core` with `wasm-host-tunnel-outbound`, `proxy-smoltcp-stack`, `dhcp-ipv4`) and TypeScript WASI/WebSocket runtime (`easytier-js/runtime`), making Architecture A a clear **GO** with zero upstream patches.

## Work done this session

- [x] Added `EasyTier/EasyTier` as git submodule at `vendor/easytier` (zero patches).
- [x] Installed Rust 1.95 (`wasm32-wasip1`), `protobuf` (`protoc`), and `binaryen` (`wasm-opt`) via Homebrew and built `prebuilds/easytier.wasm.gz` (1.53 MiB gzipped / 3.80 MiB `wasm-opt -Oz`) via `scripts/build-easytier-wasm.ts`.
- [x] Wired `easytier.wasm.gz` into `package.json`, `scripts/pack-dist.ts`, `scripts/link-dist-assets.mjs`, `tsdown.config.ts`, `vitest.config.ts`, `src/shared/ambient.d.ts`, `src/shared/protocol.ts`, and `.github/workflows/ci.yml`.
- [x] **Phase 1 (Worker & runtime):** Implemented `src/worker/easytier/{protocol,state-store,dns,runtime,worker,client}.ts`, reusing upstream `WasiClock`, `WasiPreview1`, and `WebSocketHost` via `#easytier-runtime/*`, wrapping both TCP and UDP smoltcp data-plane ABI v4 exports, RFC 1035 DNS A-record lookup over UDP, multi-tab `navigator.locks` ownership, IndexedDB state persistence (`dsh-browser-easytier-v1`), and `MessagePort` fan-out.
- [x] **Phases 2 & 3 (Host, preferences, VM `NetBackend`, overlay):** Accepted and persisted `'easytier'` in `src/worker/preferences.ts`; added `src/worker/vm/easytier-net.ts`; wired `dsh-easytier-port`, `easytier` egress, and `easytierOverlay` into `src/worker/vm/unkernel-worker.ts`; connected `boot.ts`, `main.ts`, `control.ts`, and `bootstrap.ts` (lazy Worker spawn + `window.__DSH_BROWSER__.easytier` + JSPI support detection).
- [x] **Phase 4 (Settings UI):** Enabled the `EasyTier` segment in `BackendRow` and added `EasyTierPanel` in `plugins/browser-workspace/src/client.tsx` (`zh` and `en`), including unsupported-JSPI and locked-tab states.
- [x] **Verification:** Added `tests/unit/easytier.test.ts` (protocol/config/DNS/client/NetBackend + live `prebuilds/easytier.wasm.gz` boot, `wss://` dial, and smoltcp UDP bind), updated `tests/unit/preferences.test.ts`, `tests/unit/routed-backend.test.ts`, and `tests/tailscale-remote.spec.ts` (Settings UI + live Chrome WASM worker start/stop + unsupported-JSPI check).

## Current state

| File | Change |
| --- | --- |
| `.gitmodules`, `vendor/easytier` | Added upstream EasyTier submodule (no patches) |
| `scripts/build-easytier-wasm.ts`, `prebuilds/easytier.wasm.gz` | Reproducible `wasm32-wasip1` + `wasm-opt -Oz` build (1.53 MiB gz) |
| `src/worker/easytier/{protocol,state-store,dns,runtime,worker,client}.ts` | Dedicated EasyTier Worker, WASI/JSPI runtime (TCP + UDP), client, IndexedDB store |
| `src/worker/vm/easytier-net.ts`, `src/worker/vm/unkernel-worker.ts`, `src/worker/vm/boot.ts` | `unkernel` `NetBackend`, egress selection, dynamic CIDR overlay |
| `src/worker/preferences.ts`, `src/worker/main.ts`, `src/shared/{protocol,ambient.d}.ts` | Preferences, control channel port handoff, manifest types |
| `src/page/control.ts`, `src/page/bootstrap.ts` | Lazy EasyTier Worker lifecycle and `window.__DSH_BROWSER__.easytier` API |
| `plugins/browser-workspace/src/client.tsx` | Enabled EasyTier tab and `EasyTierPanel` behind network selector |
| `tsdown.config.ts`, `vitest.config.ts`, `package.json`, `scripts/{pack-dist.ts,link-dist-assets.mjs}`, `.github/workflows/ci.yml` | Bundling, R2/prebuild linking, CI exclusions |
| `tests/unit/{easytier,preferences,routed-backend}.test.ts`, `tests/tailscale-remote.spec.ts` | Unit, live WASM, and Chrome E2E coverage |

Note: Unrelated working-tree changes from another session (`patches/deepseek-harness.patch`, `tests/e2e.spec.ts`, `vendor/deepseek-harness`, `vendor/dsh-libreoffice-kit`, the directory-picker hunks in `scripts/pack-dist.ts` and `src/worker/main.ts`, and `conversations/261202-host-owned-filesystem/*`) were left untouched and unstaged.

## Open tasks for the next agent

1. **Optional Phase 5a — guest CLI:** Add an `easytier` guest command mirroring `src/worker/vm/tailscale-command.ts` (`status`, `ip`, `nc`) if sandbox CLI introspection is desired.
2. **Optional Phase 5b — Remote SSH over EasyTier:** Add `'easytier'` as a transport in `src/worker/remote/worker.ts` and `src/remote/types.ts` if Remote Mode over EasyTier mesh is desired.
3. **Optional peer/DNS introspection:** If users want MagicDNS hostnames or a live peer table in `EasyTierPanel`, enable EasyTier's `management-rpc` feature in `scripts/build-easytier-wasm.ts` and call `easytier_rpc_request_submit` (`PeerManageRpc`).

## Key decisions

| Decision | Rationale |
| --- | --- |
| Dedicated Web Worker (`easytier-worker.js`), not Service Worker | Service Workers suspend after ~30 s idle, dropping WebSocket tunnels and smoltcp state; Dedicated Worker matches `tailscale-worker.js` with `navigator.locks` + `MessagePort` fan-out. |
| Reuse upstream `#easytier-runtime/{wasi-clock,wasi-preview1,websocket-host}.ts` | Zero upstream patches and zero duplicate WASI/WebSocket host shims; our `runtime.ts` adds UDP data-plane bindings and streaming `.wasm.gz` compilation. |
| No silent Wisp fallback when EasyTier egress is down | Matches Tailscale's exact `unreachableBackend` policy for VM traffic; UI explicitly notes page fetches remain direct/Wisp. |
| Dynamic CIDR `easytierOverlay` only when running | EasyTier subnets are user-chosen (unlike Tailscale's fixed `100.64.0.0/10`), so claiming `ipv4InCidr` only while running avoids hijacking RFC1918 addresses when disconnected. |
| Ship `easytier.<hash>.wasm.gz` separately & lazy-load | EasyTier is LGPL-3.0 and 1.53 MiB gz; lazy-loading on first use keeps initial boot untouched and cleanly isolates the LGPL-3.0 WASM artifact. |

## Blockers

- (none) — Safari/WebKit currently lacks WebAssembly JSPI (`WebAssembly.Suspending` / `WebAssembly.promising`), which `EasyTierPanel` surfaces cleanly as an unsupported-browser state.

## Suggested next step

Test against a live EasyTier `wss://` relay (or `@easytier/cloudflare` Durable Object relay) from Settings → Network → EasyTier, and decide whether to add the optional Phase 5 guest command or Remote SSH transport.
