# Handoff Note — 091445 · claude · reviewed-tailscale-remote

## Inherited context

Code review of the five commits on `main` for this thread (`a66225f` → `e553c7d`), written by the previous agent. Prior notes: `091304-…-built-ts-wasm.md`, `091310-…-built-tailscale-worker.md`, `091405-…-ported-netstack-tailscale.md`, `091414-…-built-remote-ssh-backend.md`, `091418-…-complete-tailscale-remote.md`.

The overall direction holds up: Tailscale lives in a separate worker, the Go core is split from the `js/wasm` glue, and `vendor/tailscale` needed no patches. But there are real correctness bugs, two user-facing regressions, and a fair amount of duplication and brittle coupling. The "all green" claim in the last note is overstated: the Remote Mode happy path has never actually run, and two legacy E2E specs were left stale.

Severity: **P0** = broken or data/security risk, **P1** = wrong behaviour in realistic use, **P2** = performance or maintainability, **P3** = taste or nit.

## Work done this session

- [x] Read through all of Phase 0–4: Go module, Tailscale worker/client/state store, `tailscale-fetch`, unkernel net bridge, remote bootstrap/link/transport, Settings UI, build/pack, tests.
- [x] Spot-checked the suspected bugs against the source (results below).
- [ ] No code changes made. This note is review only.

## Findings

### P0 — correctness

1. **WebSocket frames can be reordered** — `go/ts-wasm/http_js.go` `sendFn` (~L180). Each `send()` starts its own goroutine, which then waits on `writeMu`. Go doesn't guarantee goroutine start order, and `sync.Mutex` isn't FIFO, so two quick `/api/remote.mux` frames can go out in the wrong order. That breaks the mux protocol (e.g. `open` arriving after `item`). The close path has the same race against sends that are still pending. **Fix:** give each socket a single writer goroutine fed by a buffered channel, which is the same pattern `dial_js.go` already uses for TCP. Make close a sentinel in that queue.

2. **The VM loses all networking after its first reboot** — `src/worker/vm/boot.ts:245` + `unkernel-worker.ts`. `vmTailscalePort` is transferred and set to `null` on the first `spawnDshUnkernelWorker()`. Every later boot (`stopLinuxVm` from `setNetworkConfig`/`restartVmIfRunning`/bfcache `vmStop`/`resetStorage`/idle) gets a `null` client. `createTailscaleNetBackend(null)` then fails every TCP/DNS call. **Fix (and simplification):** add a `createPort` RPC to the Tailscale worker. It creates a `MessageChannel`, attaches `port2` itself, and transfers `port1` back. `dsh-host` keeps the single client it already has and asks for a fresh port on each VM boot. That also lets you delete `tailscaleVmPort` from `ControlHandshake`, the `vmPort` arg of `setTailscalePorts`, and `setVmTailscalePort`.

3. **Remote host code can read all local browser data** — `src/page/remote-transport.ts`. The remote `GET /` inline scripts and `plugins/*` bundles run as classic scripts in the **dsh-browser origin**. A remote `dsh web` (or anything that compromises it) can then read OPFS `/workspaces`, `/root/.dsh` (API keys, sessions), the Tailscale IndexedDB (node keys, *persisted SSH passwords/private keys for every saved host*), and `localStorage`. Nobody documented this or chose it on purpose. At minimum: say it in the UI/README ("connecting runs code from that host with full access to this browser profile"), and make Remote Mode refuse to start while opt-in persisted secrets exist for *other* hosts. The proper fix is to serve Remote Mode from a separate origin or subdomain. That's an architecture decision for the user.

4. **`authKey` is stored in IndexedDB permanently and broadcast to every port** — `worker.ts` `startNode(overrides)` → `store.setConfig(overrides)` saves `authKey` in plaintext. `snapshotStatus()` then sends `config` (including `authKey`) to the page, `dsh-host` and the VM ports on every status event. The key is only needed for the first registration. **Fix:** pass it to `__tsWasmCreateNode` without persisting it, and strip it from `TailscaleStatus.config`.

### P1 — correctness and regressions

5. **Two product regressions that aren't documented anywhere.** With Wisp gone and Tailscale off (the default for anonymous users):
   - DeepSeek Account sign-in (`platform.deepseek.com`, `harness.deepseek.com`) no longer works: it's CORS-blocked and there's no fallback.
   - The guest VM has no HTTPS egress at all. `fetchRoutes` only answers plain HTTP:80 for npm/pypi, so `git clone`, `curl https://…`, `pip`/`npm` over TLS all fail.

   This followed the agreed "full removal" plan, but README.md still advertises the Wisp relay and **Settings → Network**, and the UI never explains why sign-in or VM networking stopped working. Update the README, and show a clear empty-state in the account sign-in and VM network paths that points to Tailscale + Exit Node.

6. **Stale tests and copy that nobody ran.**
   - `tests/e2e.spec.ts:436` `wispAutoFallback` still drives the removed Wisp settings row and `/root/.dsh/network.json`, so it will fail.
   - `tests/vm-net.spec.ts` still references Wisp.
   - `src/sw/sw.ts` (header comment), `src/worker/node-patches.ts`, and `src/worker/account-bridge.ts` still have comments mentioning Wisp/`_relay`.
   - Only `tests/tailscale-remote.spec.ts` was run in Playwright.

7. **Remote Mode's main path has no test.** The E2E only covers a *missing* host. Three things have never been executed:
   - `connectRemoteHost` replaying the remote HTML.
   - `hookBrowserWorkspaceRegistration` wrapping `__ModuleLoader__.create` → `modules.entries.start(loader, manifest)` → `loader.create({ name })`. The shape is guessed from upstream internals; if it's wrong, the code silently does nothing and the user loses Remote Hosts / Switch-to-Local inside the UI.
   - The `/__remote_asset__` service-worker round trip.

   Add an integration test against a local mock `dsh web` (or the real `apps/web` server) behind a fake `TailscaleWorkerClient` session.

8. **`/__remote_asset__/` breaks deployments under a path prefix.** `resolveAsset` returns a path starting at the origin root, while `sw.ts` only intercepts URLs inside `registration.scope`. With `BASE_PREFIX`/a sub-path scope, the request bypasses the SW and 404s. Resolve against `document.baseURI`/scope instead. Also, before a SW controller exists, the code falls back to a dsh-browser–local URL that may not match the remote's plugin versions.

9. **`SshHostLink.waitForTailscaleRunning` can hang.** It subscribes *after* calling `getStatus()`, so a `Running` event that arrives between the two is missed and the promise never resolves. It also has no timeout. Re-check status after subscribing and add a deadline.

10. **SSH host-key prompt has no timeout.** `worker.ts` `pendingHostKeys`: if no page responds (another port, or the UI isn't mounted yet), `sshConnect` waits forever. The Go side has already cleared its deadline while it waits (`ssh_core.go` sets `SetDeadline(time.Time{})`). Add a timeout and reject on it.

11. **The `DSHAPP_DONE_<nonce>` marker is never used** (`src/remote/bootstrap.ts:220`). The handoff says it gives an "early return", but nothing reads `doneMarker`. Remote start is safe today only because `nohup … >>web.log` doesn't inherit stdout. Either implement the marker the way dsh-go does (scan stdout and resolve when the marker appears) or delete it along with the claim.

12. **Tailscale "check mode" auth is half-implemented.** The worker pins the host key for `authMethod: 'tailscale'`, but `ssh_core.go` returns before comparing it against `ExpectedFingerprint`. So the pin is recorded but never enforced. Either enforce it, or don't store it and only show it for audit purposes.

13. **Smaller logic issues:**
    - `SshHostLink.kick()` does nothing once `phase === 'failed'`. A network-online event should retry.
    - `attemptReconnect` → `open()` sets `failed` before `scheduleNextReconnect` sets `reconnecting`, so the banner flickers red/amber on every attempt.
    - The `endpoint-changed` event is emitted but nothing listens. If the plugin roster changed after a remote restart, nothing reloads.
    - `?host=local` is one-shot. The saved `remote:<id>` survives, so the next plain reload goes back into the broken host. Clear it when the override is used.
    - The Settings UI lets you delete the *currently active* remote host without confirmation, and the next reload fails.
    - `RemoteHostsGroup` reads `getLinkStatus()` once at render and never subscribes, so the status shown goes stale.
    - Clicking **Connect Tailscale** in Local Mode calls `setTailscalePorts(…, restartVmIfRunning: true)`, which silently kills running terminal sessions. Warn first, or skip the restart (moot once #2 is fixed).

### P2 — performance

14. **WASM payload is large and not compressed on one path.** `ts-wasm.wasm` is 29 MiB raw (~6.5 MiB gzip) with no `wasm-opt`.
    - The `/_pkg` CloudFront path has `Compress: false`, so users of the China mirror download the full 29 MiB.
    - The worker then keeps the whole buffer, caches it in CacheStorage, and compiles with `WebAssembly.instantiate(buffer)`, so memory peaks at about 2×.

    **Fix:** install Binaryen in CI and fail the build if `wasm-opt` is missing rather than warning. Publish a precompressed object (or check the Content-Encoding R2 serves). Use `WebAssembly.instantiateStreaming(fetch/cached Response)`.

15. **Request bodies are fully buffered.** `TailscaleWorkerClient.fetch` loads the whole body into memory (`new Response(body).arrayBuffer()`), and the Go side takes one `Uint8Array`. Large uploads in Remote Mode (`__DSH_FILE_UPLOAD__`) therefore sit in memory three times over (page, worker, Go).

16. **No backpressure on response streams.** Go reads 32 KB chunks as fast as the network delivers and pushes them into a `ReadableStream` controller that is never `desiredSize`-gated. Each chunk is also copied twice (`bytesToJS`, then `new Uint8Array(chunk)` in the worker). A large download to a slow consumer can grow memory without limit. Add a credit-based ack, the way TCP `onDrain` already works, and transfer the original buffer instead of copying it.

17. **Every WebSocket `send` is an RPC with its own `Promise` and `pending` entry** (`client.ts` `wsSend` → `call()`). Make it a fire-and-forget message for the high-frequency path. The same applies to `netTcpWrite` and `netUdpSend`.

18. **unkernel is bundled twice, and the two copies can drift.** `boot.ts` mixes vendored source (`createKernelOn`, `webPlatform`) with the npm `unkernel/web` dist (`checkSupport`, `resetDataDisk`, `opfsAvailable`, `DiskInUseError`). `worker.js` grew from 1.78 to 1.92 MB, and the npm version (`0.3.0-261208-e33fa0c`) is independent of the submodule commit. Data-disk format or worker-protocol drift between the two would be silent, and `instanceof DiskInUseError` across the copies is already broken (it only survives because there's a `name` fallback). Pick **one** source: build `vendor/unkernel` and depend on it via `file:`, or stay on npm and add a minimal patch that exposes a NetBackend hook.

### P2 — refactoring and taste

19. **`src/shared/ambient.d.ts` hand-copies unkernel internals** (`DeviceRegistry`, `serveKernel`, `createKernelOn`, …). These are untyped stubs that will drift silently. They exist only because the vendored source needs TS 7. They go away with #18.

20. **`bootstrap.ts` is now about 400 lines with two parallel worlds.** `tailscaleApi` is implemented twice with near-identical bodies. `registerServiceWorker` and the `/api/*` `window.fetch` patch are copy-pasted between `bootstrap.ts` (local) and `remote-transport.ts`. Extract three things: `createTailscaleApi(ensureClient, onBeforeStart?)`, `installApiFetchTunnel(transportFetch)`, and a `bootLocal()` / `bootRemote()` split into separate modules.

21. **`wasm_exec.js` is shipped as a separate R2 asset and loaded with `new Function(source)()`.** This needs CSP `unsafe-eval`, adds a manifest field, an R2 object and a network round trip. Simpler and equally version-safe: `import '../../../prebuilds/wasm_exec.js'` into the `tailscale-worker` bundle. The build already pairs it with the same toolchain. That deletes `tailscale.wasmExecJs`, `fetchCachedText`, and the eval.

22. **`pack-dist.ts` silently skips Tailscale when the prebuild is missing** (`existsSync ? … : undefined`). The app then fails at runtime with "manifest is missing Tailscale WASM asset entries". The prebuild is committed, so treat a missing file as a build error. Related claim in the handoff that isn't true: `prebuilds/SHA256SUMS` was never updated, and `prebuilds:check` doesn't cover `ts-wasm.wasm`/`wasm_exec.js`.

23. **A 29 MiB binary is committed to git with no LFS.** Every rebuild adds another 29 MiB to history. Consider building it in CI (Go is already needed for tests) or moving it to LFS/R2-only.

24. **The Go `js/wasm` glue (`*_js.go`, about 1,100 lines) has zero tests.** Neither does `worker.ts`. A small headless-Chrome or `node` harness test exercising `fetch`/`openWebSocket`/`dialTcp` through `__tsWasmCreateNode` with a `testcontrol` + local DERP (modelled on `vendor/tailscale/tstest/integration/jswasmtest`) would have caught #1.

25. **Shared cookie jar on the direct Tailscale session.** `NewDirectHTTPSession` (session 0) has one process-wide `cookiejar` for all host-side tailnet/exit-node fetches, and it ignores `credentials: 'omit'`. That's stateful behaviour native `fetch` in a worker doesn't have. Drop the jar for session 0 and keep jars only on pinned SSH sessions.

26. **Settings UI quality.**
    - `client.tsx` is now about 1,000 lines.
    - It uses raw `<select>`, `<textarea>` and `<input type=checkbox>` instead of the upstream primitives, so it doesn't look like the rest of Settings.
    - Modal placeholders are English-only, while the rest of the file has zh/en strings.
    - Delete has no confirmation.

    Split the Network and Remote Hosts groups into their own files.

### P3 — nits

- Every browser registers with the hostname `dsh-browser`, so a tailnet ends up with `dsh-browser`, `dsh-browser-1`, …. Add a short random or device suffix.
- `TailscaleWorkerClient` test asserts `abortedFetchId === 2`, which couples it to call order. The `ssh-link` tests use real `setTimeout` sleeps (5–20 ms), which makes them flaky on slow CI. Use fake timers.
- `isTailscaleIp` doesn't handle IPv4-mapped IPv6 or `100.100.100.100` (fine, it's inside the range). `isTailnetHost` falls through to native `fetch` for MagicDNS short names until the first `status` arrives.
- `webPlatform(new URL('../vm/unkernel.wasm', import.meta.url))` passes a placeholder default-kernel URL that is never used. That's misleading; pass the real kernel URL or add a comment.

## Open tasks for the next agent

Ordered by priority:

1. Fix #1: a single writer goroutine per WebSocket in `go/ts-wasm/http_js.go`.
2. Fix #2: the Tailscale worker `createPort` RPC, a fresh port per VM boot, and removal of the `vmPort` plumbing.
3. Fix #4: don't persist or broadcast `authKey`.
4. Fix or delete the stale tests (#6), and update README for the regressions (#5).
5. Fix #9, #10, #11, and the #13 items.
6. Write a Remote Mode happy-path integration test (#7) and fix the asset path (#8).
7. Performance: `wasm-opt` + compression + streaming compile (#14), backpressure (#16), and making WebSocket and TCP sends fire-and-forget (#17).
8. Refactors: unify the unkernel source and delete `ambient.d.ts` (#18/#19), bundle `wasm_exec.js` (#21), split `bootstrap.ts` (#20), hard-fail `pack-dist` (#22).

## Key decisions needing the user

| Question | Why it matters |
| --- | --- |
| Remote Mode origin isolation (#3) | Running remote code same-origin exposes all local workspaces and stored secrets. Options: accept and document, or use a separate origin/subdomain for Remote Mode. |
| Default-user regressions (#5) | Anonymous users lost DeepSeek Account sign-in and VM HTTPS egress. Confirm that's acceptable or decide on a replacement. |
| `ts-wasm.wasm` in git (#23) | 29 MiB of history per rebuild. Options: CI build, LFS, or R2-only. |

## Blockers

- None for review. Fixes #3 and #5 are product decisions for the user.

## Suggested next step

Fix P0 #1 (WebSocket write ordering) and #2 (VM port consumed once) first. Both break core paths and are small, contained changes.
