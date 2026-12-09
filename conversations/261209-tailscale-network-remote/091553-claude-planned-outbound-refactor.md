# Handoff Note — 091553 · claude · planned-outbound-refactor

## Inherited context

- Thread: `conversations/261209-tailscale-network-remote/`. HEAD is `e553c7d`.
- This note reviews Gemini's plan `091550-gemini-planned-multi-outbound.md` and proposes a replacement.
- Background:
  - My review `091445-claude-reviewed-tailscale-remote.md` (P0 bugs #1–#4, the stale tests, and the anonymous-user regressions).
  - The user's pivot: Wisp is the default, Tailscale is opt-in, regular SSH over Wisp is a first-class remote transport, and future outbounds (EasyTier) should be able to plug in cleanly without speculative code.

## Review of the Gemini plan (091550)

**I agree with:**

- Wisp as the default, Tailscale opt-in and lazy-loaded.
- Restoring the Wisp files from `da8e5d7^` rather than rewriting them.
- SSH over Wisp reusing `src/remote/*` and `remote-transport.ts` unchanged.
- A transport-neutral host store, so a Wisp-SSH host never spawns `tailscale-worker.js`.
- Reverting the `v2 deleted_classes` migration. It was never deployed, so keeping the `v1` migration is correct.

**Issues:**

1. **The "inherited context" claim that everything is green is wrong.** `tests/e2e.spec.ts` (`wispAutoFallback`) and `tests/vm-net.spec.ts` were never run after Wisp was removed, and the four P0 bugs from 091445 are still open. The plan doesn't mention them at all.

2. **The proposed `NetworkOutbound` interface is too wide, and it mixes concerns.**
   - It has `fetch`, `createVmNetSpec`, `canProxyPublicFetch`, `isAvailable`, `matchesHost` and `reset`.
   - Host `fetch`, VM networking and SSH need *different* primitives. Putting all of them on every outbound forces each future backend to implement six methods. Some are meaningless for some backends: Wisp has no "hosts it owns", and Tailscale's `createVmNetSpec` returns a spec the router then has to interpret.
   - It also blurs two separate roles:
     - **Overlay:** a private mesh that *owns* certain addresses (Tailscale today, EasyTier later).
     - **Egress:** where public-internet traffic leaves. Today that's Wisp or a Tailscale exit node.

3. **"Switch the VM between a Wisp and a Tailscale NetSpec" is the more complex option, and it's worse.**
   - It forces a VM restart on every toggle, which kills terminals.
   - With a Tailscale overlay but no exit node, the VM would have to pick between tailnet access and internet access.
   - Splitting routing *inside* the VM backend is both simpler and strictly better (see Design §2).

4. **`ssh-wisp.wasm` with a new Wisp client written in Go duplicates protocol code we already have.**
   - `vendor/unkernel/js/core/net-wisp.ts` (`wispBackend`) is already a battle-tested Wisp v1 client.
   - unkernel's `NetBackend` (`connect`/`udp`/`lookup`) is *already* the "byte-stream dialer" contract an outbound needs.
   - `createTailscaleNetBackend` already implements it for Tailscale.
   - Writing a second Wisp client in Go, plus its own framing tests, is new code we don't need.

5. **Two separate SSH stacks.** Under the Gemini plan, both `ts-wasm` and `ssh-wisp` would contain the SSH/HTTP-session/WebSocket code, compiled twice and kept in sync forever.

6. **Ordering.** Step 1 rewrites host `fetch` and VM networking at the same time as introducing the abstraction, while the VM port bug (091445 #2) sits right in that code. Fix the bug as part of the same step.

7. **Port-22 abuse concern.** Not a new exposure. Public Wisp already lets the VM open TCP to any public port except SMTP, and SSH over Wisp gives users no capability they don't already have. Keep the existing policy (TCP-only, private and loopback IPs blocked, stream limits) and add nothing new.

## Design (replacement)

### 1. One contract: unkernel's `NetBackend`

```text
NetBackend { connect(addr, events), udp?(addr, events), lookup(name), close?() }
```

| Role | Implementation (all already exist) |
| --- | --- |
| Egress: Wisp (default) | `wispBackend(wispUrl)` from unkernel |
| Overlay: Tailscale | `createTailscaleNetBackend(client)` (`src/worker/vm/tailscale-net.ts`) |
| Future overlay: EasyTier | Another `NetBackend`. Nothing else changes. |

The only new piece is a small router, `src/worker/net/routed-backend.ts`, of about 60 lines:

```ts
routedBackend({
  overlays: [{ owns(host) => boolean, backend }],
  egress: () => backend,
}): NetBackend
```

- `lookup(name)`: if an overlay claims the name (MagicDNS short names, `*.ts.net`, netmap peers), ask that overlay; otherwise ask the egress.
  - Wisp hands out synthetic `198.18.0.0/15` addresses, so the egress side stays unambiguous.
- `connect`/`udp`: route by destination. Addresses an overlay owns (e.g. `100.64.0.0/10`, `fd7a:115c:a1e0::/48`) go to that overlay; everything else goes to the egress.
- Egress choice: the Tailscale exit-node backend when the user has selected an exit node and opted in; otherwise Wisp.

Wisp isn't modelled as an "outbound class" with flags. It's just the default egress `NetBackend`. Adding EasyTier means writing one `NetBackend` plus an `owns()` predicate.

### 2. Who uses the contract

| Consumer | How it uses the contract |
| --- | --- |
| **unkernel VM** (`unkernel-worker.ts`) | `routedBackend` wrapped in `fetchRoutes`. Wisp egress is always present. The Tailscale overlay slot can be filled **at runtime** with a `dsh-tailscale-port` message at any time, so the VM never restarts when Tailscale is toggled. Fixes 091445 #2. |
| **SSH remote backend** (new small `ssh.wasm`) | The Go SSH client dials through a JS `NetBackend` bridge. That backend is Wisp or Tailscale depending on the host's `transport`. |
| **Host `fetch`** (`dsh-host`) | Not built on `NetBackend`, because TLS has to terminate somewhere. A small router decides:<br>1. Native `fetch` for same-origin, loopback, and CORS-friendly destinations.<br>2. Overlay-owned hosts go to Tailscale Go `net/http` (`client.fetch(0, …)`).<br>3. Public destinations blocked by CORS go to the Tailscale exit node if the user opted in; otherwise to Wisp via `epoxy-tls` (the restored `wisp-fetch.ts`). |

### 3. A single SSH/HTTP-session stack

- Move `http_core.go` and `ssh_core.go` (with their tests) into `go/remote-core/`.
  - The tailnet-IP check for Tailscale SSH becomes an injected predicate, so `remote-core` doesn't import `tailscale.com`.
- Build `go/ssh/` into `prebuilds/ssh.wasm`. Its whole job is `remote-core` plus a `DialFunc` backed by a JS `dial(host, port)` duplex. The duplex has the pause/resume backpressure that `NetConnection` already has.
- Add `src/worker/remote/worker.ts`, the "remote worker". It loads `ssh.wasm` and builds the `NetBackend` the host's transport needs:
  - **Wisp:** `wispBackend(url)` inside this worker. `tailscale-worker.js` is never loaded.
  - **Tailscale:** a port obtained through a new `createPort` RPC on the Tailscale worker, wrapped by `createTailscaleNetBackend`.
- Delete the SSH, pinned-session and WebSocket exports from `ts-wasm`. It keeps only the node, `dial`/`lookup`, and direct `fetch`.
- Fix 091445 #1 (WebSocket write ordering) in the moved code: one writer goroutine per socket.
- Cost: SSH bytes in Tailscale mode take one extra `MessagePort` hop (page → remote worker → Tailscale worker). That's negligible for terminal and mux traffic, and in exchange one SSH stack serves every transport.
- **Size check before committing:** expected roughly 5–8 MB raw, about 2 MB gzip. If it's much larger, look at the imports (no `net/http` server code, no `tailscale.com`).

### 4. Transport-neutral host store

- Move `RemoteHostConfig`, host-key pins and opt-in secrets out of the Tailscale worker's IndexedDB into a page-side `src/remote/host-store.ts` (its own database, `dsh-browser-remote-v1`).
- Add `transport: 'wisp' | 'tailscale'` to each host:
  - Manually entered hosts default to `'wisp'`.
  - Hosts quick-added from Tailnet peers default to `'tailscale'`.
  - `authMethod: 'tailscale'` is only allowed when `transport === 'tailscale'`.
- Remote Mode boot spawns only the remote worker. It spawns the Tailscale worker only when the host's transport is `'tailscale'`.

## Plan: atomic phases, each tested, with a handoff note and a commit

### Phase A — Restore Wisp as the default egress, add routed VM networking, fix P0s

1. Restore from `da8e5d7^`:
   - `src/worker/wisp-fetch.ts` and its unit test.
   - `src/edge/wisp-server.mjs` and `.d.mts`.
   - `container/wisp/*`, `WispContainer` in `src/edge/worker.js` and `worker.d.ts`.
   - `wrangler.toml`, with the `v2` migration removed.
   - `scripts/serve.mjs`, the `epoxy.wasm` copy in `pack-dist.ts`, `__DSH_RELAY__` in `tsdown.config.ts`.
   - The `package.json` dependencies, `vitest*.config.ts`, and `tests/cloudflare/*`.
   - The `NetworkConfigStatus`/`getNetworkConfig`/`setNetworkConfig` control ops.
   - The Wisp proxy row in Settings, placed next to the Tailscale section.
2. Replace `tailscale-fetch.ts` with the host-fetch router from Design §2.
   - `wisp-fetch.ts` stays the public egress for anonymous users.
   - Tailscale handles overlay hosts, plus the exit node when opted in.
   - Native-first behaviour stays the same.
3. VM networking:
   - Add `src/worker/net/routed-backend.ts`.
   - In `unkernel-worker.ts`, the `dsh` backend spec becomes `{ kind: 'dsh-routed', wispServers, routes }`.
   - Tailscale ports can attach and detach at runtime.
   - Add a `createPort` RPC to the Tailscale worker. `dsh-host` keeps one Tailscale client, asks it for a fresh port on each VM boot or whenever Tailscale is enabled, and forwards that port to the unkernel worker.
   - Remove `tailscaleVmPort`, `setVmTailscalePort`, and `restartVmIfRunning`.
4. Fix 091445 #4: don't persist or broadcast `authKey`.
5. Tests:
   - Restore `wisp-fetch.test.ts`. `wispAutoFallback` in `e2e.spec.ts` should pass again.
   - Audit `vm-net.spec.ts`.
   - Update `tailscale-fetch.test.ts` into a router test.
   - Add `routed-backend.test.ts` covering MagicDNS → overlay, synthetic IPs → egress, the exit-node switch, and late overlay attach.
6. Verify: `typecheck`, `build`, `test:unit`, `test:cloudflare`, and Playwright `e2e.spec.ts`, `vm-net.spec.ts`, and `tailscale-remote.spec.ts`. Then write the handoff note and commit.

### Phase B — Single SSH stack (`go/remote-core` + `ssh.wasm` + remote worker)

1. Extract `go/remote-core/` and move the Go tests with it.
2. Create `go/ssh/` (the JS dial bridge and the JS-facing API) and `scripts/build-ssh-wasm.ts`. Use the same toolchain as `wasm_exec.js`, and add the result to `SHA256SUMS`.
3. Add `src/worker/remote/{worker,client}.ts`. Move the SSH, HTTP-session and WebSocket parts of `TailscaleWorkerClient` here. The Tailscale client keeps the node lifecycle, `fetch(0)`, the net ops, and `createPort`.
4. Switch `SshHostLink` and `connectRemoteHost` to the remote client.
5. Fix 091445 #1 (WebSocket write ordering), #9 (`waitForTailscaleRunning` race and timeout), #10 (host-key prompt timeout), and #11 (implement or delete `DSHAPP_DONE`).
6. Strip SSH and HTTP-session code from `ts-wasm`, then rebuild it and record the size change.
7. Verify: `go test -race` in all three modules, plus `typecheck`, `test:unit`, `build`, and Playwright. Then write the handoff note and commit.

### Phase C — Transport-neutral hosts and SSH over Wisp end to end

1. Add `src/remote/host-store.ts` and a one-time move of any existing hosts out of the Tailscale IndexedDB, if a user already has some. There are no released users, so simply dropping them is also acceptable; confirm with the user.
2. Add the `transport` field. Remote Mode boot spawns workers per transport.
3. Settings → Remote Hosts gets a transport selector, and `authMethod: 'tailscale'` is gated on `transport === 'tailscale'`.
4. Add an E2E test for SSH over Wisp:
   - Local `scripts/serve.mjs` Wisp, with private IPs allowed in test mode.
   - A Go test sshd that execs the bootstrap scripts against a fake `dsh web` on loopback.
   - Remote Mode boots, `GET /` is replayed, and `/api/remote.mux` round-trips.
   - This finally covers 091445 #7.
5. Verify, write the handoff note, and commit.

### Later (not in this refactor)

- 091445 P2 items:
  - `wasm-opt` with compression and `instantiateStreaming`.
  - Response backpressure.
  - Making WebSocket and TCP sends fire-and-forget.
  - A single source for unkernel, deleting `ambient.d.ts`.
  - Bundling `wasm_exec.js`.
  - Splitting `bootstrap.ts`.

## Key decisions

| Decision | Rationale |
| --- | --- |
| The outbound contract is unkernel's existing `NetBackend` | Already implemented by Wisp (`wispBackend`) and Tailscale (`createTailscaleNetBackend`), so no new abstraction is needed. EasyTier would be one more `NetBackend` with an `owns()` predicate. |
| Separate **overlay** (owns addresses) from **egress** (public internet) | Matches the real domain. The VM gets tailnet *and* internet with no restart. The exit node becomes an egress choice, not a mode. |
| One Go SSH stack (`remote-core`) behind a JS dial bridge | Avoids a second Wisp client in Go and two copies of the SSH/HTTP/WebSocket code. The transport is just which `NetBackend` gets passed in. |
| Host `fetch` stays a small explicit router, not a `NetBackend` | TLS has to terminate on the client. Wisp uses `epoxy-tls`; Tailscale uses Go `net/http`. Forcing both through one interface buys nothing. |
| No new Wisp port-22 policy | SSH over Wisp gives users no capability they don't already have through the VM. |

## Questions for the user

1. **Phase C migration:** may existing saved remote hosts be dropped? There are no released users yet.
2. **Remote Mode origin isolation** (091445 #3) is still open. Remote host code runs in the dsh-browser origin. Accept and document it, or plan a separate origin.
3. **`ts-wasm.wasm` in git:** 29 MiB per rebuild. Build it in CI, use LFS, or keep committing it.

## Blockers

- None for Phase A.

## Suggested next step

Start Phase A by restoring Wisp from `da8e5d7^`, adding `routed-backend.ts` with runtime-attachable Tailscale overlay ports in `unkernel-worker.ts`, and replacing `tailscale-fetch.ts` with the host-fetch router.
