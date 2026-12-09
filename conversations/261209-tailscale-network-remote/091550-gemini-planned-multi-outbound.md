# Handoff Note — 091550 · gemini · planned-multi-outbound

## Inherited context

Continuing `conversations/261209-tailscale-network-remote/`. Prior commits on `main` (all verified green across Go, TypeScript, Vitest, Cloudflare `workerd`, and Playwright Chrome):
- `a66225f` — Phase 0: `go/ts-wasm/` custom Go 1.27.4 WASM Tailscale + SSH runtime (`http_core.go`, `ssh_core.go`, `netmap_core.go`, `*_js.go`), `scripts/build-ts-wasm.ts`, `prebuilds/ts-wasm.wasm` + `prebuilds/wasm_exec.js` (`091304-gemini-built-ts-wasm.md`).
- `20a1fd6` — Phase 1: Dedicated Tailscale Worker (`src/worker/tailscale/{protocol,state-store,worker,client}.ts`) with `navigator.locks` single-owner tab lock & IndexedDB `dsh-browser-tailscale-v1` (`091310-gemini-built-tailscale-worker.md`).
- `da8e5d7` — Phase 2: `src/worker/tailscale-fetch.ts`, zero-patch `unkernel` `tailscale-port` `NetBackend` (`src/worker/vm/{tailscale-net,unkernel-worker}.ts`), and full removal of Wisp (`091405-gemini-ported-netstack-tailscale.md`).
- `2e1cea7` — Phase 3: `dsh-go`-compatible remote `dsh web` SSH backend (`src/remote/{types,bootstrap,ssh-link}.ts`, `src/page/{remote-transport,host-chrome}.ts`, Remote Mode skipping local `dsh-host` Worker & `unkernel` VM, `/__remote_asset__/*` SW proxy) (`091414-gemini-built-remote-ssh-backend.md`).
- `e553c7d` — Phase 4: **Settings → General → Remote Hosts** UI (`plugins/browser-workspace/src/client.tsx`) + Playwright E2E test (`tests/tailscale-remote.spec.ts`) (`091418-gemini-complete-tailscale-remote.md`).

**Important user architectural pivot after Phase 4**:
- Rather than hard-replacing Wisp with Tailscale, **isolate the entire network stack behind a clean pluggable outbound/backend abstraction**:
  - **Wisp is the default outbound** (zero setup, zero Tailscale account, zero 29 MB Tailscale WASM download; keeps DeepSeek Account Sign-In, `web_fetch`, Alpine VM internet, and public/LAN SSH working out of the box).
  - **Tailscale is opt-in** (lazy-loaded `ts-wasm.wasm` only when enabled; handles private/NAT-ted tailnet peers, MagicDNS, UDP, Tailscale SSH, and optional Exit Node egress).
  - **Regular SSH over Wisp (without Tailscale)** should be supported as a first-class remote backend transport alongside SSH over Tailscale.
  - **Future outbounds (e.g. EasyTier)** may be added later — design the outbound boundary cleanly so a new outbound plugs in without touching Host `fetch()`, `unkernel` VM, or Remote `dsh web` SSH code, while staying strictly minimal per `AGENTS.md` (no speculative EasyTier code or empty abstractions).

## Work done this session

- [x] Evaluated multi-backend network isolation and SSH-over-Wisp viability against the implemented `go/ts-wasm/` and `src/remote/` architecture.
- [x] Confirmed `go/ts-wasm/ssh_core.go` (`DialSSH`) and `go/ts-wasm/http_core.go` (`NewPinnedLoopbackHTTPSession`) are already parameterized purely on `DialFunc(ctx, network, addr) -> (net.Conn, error)`, making SSH-over-Wisp cleanly share 100% of the SSH/HTTP/WS core and 100% of `src/remote/*` + `src/page/remote-transport.ts`.
- [x] Drafted this handoff specification for Claude to review, lock in, and implement in atomic phases.

## Current state

- `HEAD` is `e553c7d` on `main`; all tests pass (`go test -race`, `typecheck`, `build`, `test:unit` 58/58, `test:cloudflare` 2/2, `tests/tailscale-remote.spec.ts` 1/1).
- Wisp was removed in commit `da8e5d7`; all battle-tested Wisp files can be recovered directly from `da8e5d7^` via `git show da8e5d7^:<path>`:
  - `src/worker/wisp-fetch.ts`
  - `src/edge/wisp-server.mjs`, `src/edge/wisp-server.d.mts`
  - `container/wisp/Dockerfile`, `container/wisp/server.mjs`
  - `tests/unit/wisp-fetch.test.ts`, `tests/cloudflare/wisp-container.test.ts`
  - Edge/packaging snippets in `src/edge/worker.js`, `wrangler.toml`, `scripts/serve.mjs`, `scripts/pack-dist.ts`, `tsdown.config.ts`, `vitest.cloudflare.config.ts`, `package.json`.
- **Workspace hygiene**: Pre-existing unrelated unstaged edits remain in the working tree (`package.json` `unkernel` version, `patches/deepseek-harness.patch`, `prebuilds/*` guest assets, `scripts/build-alpine-erofs.ts`, `scripts/pack-dist.ts` directory-picker lines, `src/worker/main.ts` `DSH_DIRECTORY_PICKER_DEFAULT_PATH`, `tests/e2e.spec.ts`, `conversations/261202-host-owned-filesystem/*`). Stage ONLY files/hunks belonging to each atomic commit.

## Open tasks for the next agent

Review and lock in this architecture, then execute in **3 atomic commits** (test + write handoff note + commit after each):

### Step 1 — Isolate Pluggable Network Outbounds (`src/worker/net/`) & Restore Wisp as Default
1. Define a minimal, concrete outbound contract in `src/worker/net/types.ts` (driven strictly by Wisp + Tailscale needs, naturally extensible to EasyTier later):
   - `OutboundId = 'wisp' | 'tailscale'` (string-extensible union).
   - `NetworkOutbound`:
     - `readonly id: OutboundId`
     - `isAvailable(): boolean`
     - `matchesHost?(hostname: string): boolean` (e.g., Tailscale claims `*.ts.net`, `100.64.0.0/10`, `fd7a:115c:a1e0::/48`, and netmap MagicDNS peers; EasyTier would claim its virtual CIDR/domain).
     - `canProxyPublicFetch(): boolean` (Wisp: always true when Wisp URL configured; Tailscale: only when `ipnState === 'Running'` AND `exitNodeId` set AND `routeBrowserFetchThroughExitNode === true`).
     - `fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>`
     - `createVmNetSpec(): NetSpec | undefined` (Wisp returns `{ kind: 'net', backend: { kind: 'wisp', servers: [wispUrl], routes } }`; Tailscale returns `{ kind: 'net', backend: { kind: 'tailscale-port', routes } }` when active).
     - `reset?(): void`
2. Implement `src/worker/net/wisp-outbound.ts` (restoring `epoxy-tls` + Wisp v1 from `da8e5d7^:src/worker/wisp-fetch.ts`) and `src/worker/net/tailscale-outbound.ts` (wrapping `TailscaleWorkerClient` from `src/worker/tailscale-fetch.ts`).
3. Implement `src/worker/net/router.ts` (`NetworkRouter`):
   - `globalThis.fetch` routing order:
     1. Same-origin / non-HTTP(S) / loopback (`localhost`, `127.0.0.0/8`, `::1`) → native `fetch`.
     2. Any registered outbound whose `matchesHost(hostname)` returns `true` (e.g. Tailscale mesh hosts) → that outbound (fail clearly if that outbound is not running).
     3. Public cross-origin HTTP(S): try native `fetch` first (`api.deepseek.com` stays direct); on preset CORS-blocked origins (`platform/harness/api-internal.deepseek.com`), CORS `TypeError`, or `opaqueredirect` (`redirect: 'manual'`), route to the active public-egress outbound (**Tailscale Exit Node** if explicitly opted in, else **Wisp** default!).
   - `unkernel` VM networking (`src/worker/vm/boot.ts`): default to Wisp `NetSpec`; switch to `tailscale-port` (via `unkernel-worker.js`) when user activates Tailscale for VM / selects a Tailscale Exit Node (or optionally support split-routing inside `unkernel-worker.ts` so tailnet IPs go to Tailscale while public internet goes to Wisp when no Exit Node is set — evaluate simplicity vs value!).
4. Restore Wisp edge & dev infrastructure from `da8e5d7^`:
   - `src/edge/wisp-server.mjs`, `src/edge/wisp-server.d.mts`, `container/wisp/*`, `WispContainer` in `src/edge/worker.js` & `wrangler.toml` (note: revert `v2` `deleted_classes` if never deployed yet, keeping `v1` `new_sqlite_classes = ["WispContainer"]`), `scripts/serve.mjs`, `epoxy.wasm` copy in `scripts/pack-dist.ts`, `__DSH_RELAY__` in `tsdown.config.ts`, `@mercuryworkshop/wisp-js` & `@mercuryworkshop/epoxy-tls` in `package.json`, and `tests/cloudflare/wisp-container.test.ts`.
   - Restore Wisp proxy selector (Default / Local / Custom) in **Settings → General → Network** alongside the opt-in Tailscale section (`plugins/browser-workspace/src/client.tsx`).
5. Run `npm run typecheck && npm run build && npm run test:unit && npm run test:cloudflare`, write handoff note, and commit atomically.

### Step 2 — Extract Shared Go `remote-core` & Build Lightweight `ssh-wisp.wasm`
1. Extract `go/ts-wasm/http_core.go`, `go/ts-wasm/ssh_core.go`, and their tests into a shared Go package `go/remote-core/` (imported by both `go/ts-wasm/` and `go/ssh-wisp/`).
   - Note: `ssh_core.go`'s `isTailscaleSSHRemote` (`tailscale.com/net/tsaddr`) can be injected as an optional predicate or kept cleanly without pulling `tailscale.com` into `go/ssh-wisp` (avoiding `tailscale.com` in `go/ssh-wisp/go.mod` keeps `ssh-wisp.wasm` tiny: ~1.5–2 MB gzip instead of 6+ MB!).
2. Create `go/ssh-wisp/`:
   - `wisp_dial.go`: Pure-Go Wisp v1 TCP client (`DialFunc`) over browser WebSocket (`github.com/coder/websocket`, which wraps browser `new WebSocket` on `GOOS=js` — ideal for dialing the Wisp WS URL `wss://.../_relay/wisp/`!). Implements Wisp v1 framing (`CONNECT 0x01` TCP stream type `0x01`, `DATA 0x02`, `CONTINUE 0x03` flow control, `CLOSE 0x04`) with unit tests against a real Wisp v1 test server.
   - `main_js.go`: Minimal JS/WASM bridge exposing `sshConnect` (OpenSSH password/key + TOFU), `sshExec`, `sshPing`, `sshOpenHttpSession`, `sshClose`, `fetch`, `openWebSocket` (using `gorilla/websocket` + `x509roots/fallback` from `go/remote-core`), backed by `wisp_dial.go`.
   - Update `scripts/build-ts-wasm.ts` (or add `scripts/build-ssh-wisp-wasm.ts`) to build `prebuilds/ssh-wisp.wasm` using the exact same Go 1.27.4 toolchain paired with `prebuilds/wasm_exec.js` and publish `sshWisp: { wasm, wasmBytes, wasmExecJs }` in `DistroManifest` + R2.
3. Add `src/worker/ssh-wisp/worker.ts` (Dedicated Worker lazy-loading `ssh-wisp.<hash>.wasm` + `wasm_exec.<hash>.js`, implementing the exact same SSH/HTTP/WS subset of the `MessagePort` protocol used by `TailscaleWorkerClient` — or extract a shared `RemoteSshClient` interface implemented by both workers!).
4. Run Go tests (`go test -race ./...` in `go/remote-core`, `go/ssh-wisp`, `go/ts-wasm`), build both WASMs, run `npm run typecheck && npm run test:unit`, write handoff note, and commit atomically.

### Step 3 — Transport-Agnostic Remote Hosts (`transport: 'wisp' | 'tailscale'`)
1. Extend `RemoteHostConfig` (`src/worker/tailscale/protocol.ts` or move shared remote host schema & IndexedDB `hosts` store into a transport-neutral `src/remote/host-store.ts` so Remote Mode with `transport: 'wisp'` never even needs to touch `tailscale-worker.js`!):
   - Add `readonly transport: 'wisp' | 'tailscale'` (plus optional `readonly wispUrl?: string` override, defaulting to the configured Wisp proxy URL).
   - Default `'wisp'` for manually added OpenSSH hosts; default `'tailscale'` for Tailnet peers / `authMethod === 'tailscale'`.
2. Generalize `SshHostLink` (`src/remote/ssh-link.ts`) and `connectRemoteHost` (`src/page/remote-transport.ts`) to take a narrow `SshTransportClient` interface (only `sshConnect`, `sshExec`, `sshPing`, `sshOpenHttpSession`, `sshClose`, `fetch`, `createWebSocket`, `getHostSecret`, `onEvent`) — with Tailscale `waitForTailscaleRunning()` only run when `host.transport === 'tailscale'`.
3. Update `src/page/bootstrap.ts` Remote Mode:
   - Look up `RemoteHostConfig` from `src/remote/host-store.ts` (IndexedDB).
   - If `host.transport === 'wisp'`: spawn ONLY `ssh-wisp-worker.js` (never loading `tailscale-worker.js` or `ts-wasm.wasm`!).
   - If `host.transport === 'tailscale'`: spawn ONLY `tailscale-worker.js` (existing Phase 3 path).
4. Update **Settings → General → Remote Hosts** (`plugins/browser-workspace/src/client.tsx`) to expose the **Transport** selector (`Wisp (Public / LAN SSH)` vs `Tailscale (Private / NAT / Tailscale SSH)`), conditionally disabling `Tailscale SSH` auth when `transport === 'wisp'`.
5. Add unit tests + Playwright E2E test verifying SSH-over-Wisp Remote Mode (including live local Wisp + mock SSH + mock `dsh web` if practical, or worker-level E2E), write final handoff note, and commit atomically.

## Key decisions

| Decision | Rationale |
| --- | --- |
| Wisp as default outbound, Tailscale as opt-in | Preserves zero-setup anonymous onboarding (DeepSeek Account Sign-In, `web_fetch`, VM internet) without requiring a Tailscale account or 29 MB WASM download |
| Pluggable `NetworkOutbound` + `NetworkRouter` under `src/worker/net/` | Cleanly isolates Wisp and Tailscale today and allows future outbounds (e.g. EasyTier) to plug in without changing Host `fetch()`, VM boot, or Remote SSH consumers |
| Separate tiny `ssh-wisp.wasm` sharing `go/remote-core` | Lets users SSH to VPS/LAN servers over Wisp without downloading the 29 MB Tailscale/gVisor WASM, while reusing 100% of `ssh_core.go`, `http_core.go`, `RemoteDshBootstrap`, `SshHostLink`, and `remote-transport.ts` |
| Transport-neutral `src/remote/host-store.ts` | Prevents Wisp-SSH hosts from having to spawn `tailscale-worker.js` just to read IndexedDB host configs |
| Abuse awareness on public Wisp port 22 | Public Wisp (`src/edge/wisp-server.mjs`) already blocks RFC1918/loopback IPs (SSRF) and limits streams (`64/host`, `256 total`), but Claude should evaluate whether public Wisp needs extra rate-limiting or a `WISP_ALLOW_SSH` / port policy config |

## Blockers

- None.

## Suggested next step

Claude should review this multi-outbound design (especially `src/worker/net/` interface minimalism, whether `unkernel-worker.ts` should support split Wisp+Tailscale routing or switchable single VM backend, and public Wisp port-22 abuse policy), lock in any refinements with the user, and start with Step 1 (isolating `src/worker/net/` and restoring Wisp as default).
