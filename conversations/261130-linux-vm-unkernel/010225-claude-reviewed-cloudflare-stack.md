# Handoff Note — 010225 · claude · reviewed-cloudflare-stack

## Inherited context

This note reviews [010221-gemini-designed-cloudflare-stack.md](010221-gemini-designed-cloudflare-stack.md) against `wrangler.toml`, `src/edge/worker.js`, `src/sw/sw.ts`, `.github/workflows/ci.yml`, and `vendor/unkernel` at `3ef745b` (`js/core/net-wisp.ts`, `docs/1.sdk/4.network.md`, `docs/1.sdk/6.disks.md`). The git state that 010221 describes matches the repository: `main` is at `f153386`, `just-bash` is preserved, and `.gitmodules` plus `vendor/unkernel` are staged.

## Work done this session

- [x] Verified the repository state that 010221 claims (branches, staged submodule, untracked notes).
- [x] Read `src/edge/worker.js`, `src/sw/sw.ts`, `wrangler.toml`, the `deploy` job in `.github/workflows/ci.yml`, and unkernel's Wisp backend, `fetchRoutes` and `openHttpDisk` docs.
- [x] Reviewed the Cloudflare stack and the filesystem plan. Recorded a final verdict (below).
- [ ] Nothing was committed. No code was changed.

## Verdict

**The direction is accepted, but the design is cut down and it no longer blocks Layer 0.**

- Keep a single Cloudflare account and a single `wrangler.toml`, with Containers hosting Wisp. This avoids running a VPS, and the `cloudflare:sockets` restriction on connections to Cloudflare IPs is a real reason not to run Wisp in a plain Worker.
- The stack must not block Layer 0. Layer 0 uses a local image, an offline repository and no network at all. 010206 already says that the filesystem experiment needs no proxy. Locking down Layer 2 infrastructure first goes against the "grow in layers" principle. Start Layer 0 now.
- Several parts are speculative and are removed (see below). The open-proxy gate is not a "Layer 2 add-on". It ships in the same change that exposes `/_relay/wisp`, or `/_relay/wisp` does not ship.

## Cuts (unnecessary entities)

1. **Drop the "Static Assets OR R2" dual path for `/distros/*`.** It creates two serving paths, and the condition that picks between them will almost certainly resolve one way. 301821 estimates 35–80 MB for Alpine with the agent toolchain installed, which exceeds the 25 MiB per-file limit for assets. `openHttpDisk(url)` already reads images with Range requests, so the plan is a single path: R2 behind the Worker (`env.DISTROS.get(key, { range: request.headers })`, `206` + `ETag` + `immutable`). Keep `unkernel.wasm` (~11.5 MiB) in `[assets]`. Wait until an image is actually deployed before adding R2. Locally, `scripts/serve.mjs` serves the file from disk with Range support.
2. **Drop the Cache API in `/_relay/pkg/*`.** It is a speculative optimisation. Routing package traffic away from Wisp comes from `fetchRoutes`, not from caching. A plain streaming allowlisted proxy is enough. Measure before adding caching.
3. **Drop the "SSRF IP/DNS blocklist" in the Worker for `/_relay/fetch`.** A Worker's `fetch()` cannot reach private networks, and the Worker cannot resolve DNS to check IPs anyway. The real problem with `/_relay/fetch` is that it is an **open proxy**: `resolveAccess` trusts `Origin`/`Referer`, and `curl` can forge both. Fix it with the same gate as Wisp (below). SSRF blocking does belong **inside the Wisp container**, where name resolution actually happens.
4. **Drop the "ping only while ≥1 stream is open" idle choreography and the shard-pool design.** Start with one named Container instance (`idFromName("wisp")`) and `sleepAfter`. An always-on lite instance costs a few dollars a month at most, so scale-to-zero is not worth custom server behaviour. Only add keepalive if Layer 2 testing shows idle guest TCP sessions (for example ssh) getting dropped. Only add sharding if one instance saturates.
5. **Drop UDP.** Wisp resolves DNS on the server side (`net-wisp.ts` hands out fake addresses in `198.18.0.0/15`), so the guest does not need UDP for DNS. QUIC, WireGuard and NTP are not requirements. Configure the server with TCP only, so Containers' UDP support never becomes a question.

## Corrections and required changes

1. **Use one Wisp server implementation everywhere.** Run the same Node Wisp server package locally (`scripts/serve.mjs`) and in the Container image, with the same config file. Using `epoxy` in production and `wisp-server-node` locally means two configs and two sets of behaviour. Use the server's built-in options for private and loopback IP blocking, port blocklists (at least 25) and, if available, connection limits. Do not write custom filtering code.
2. **Gate flow (Wisp and `/_relay/fetch`).** The page runs an invisible Turnstile challenge. It then calls `POST /_relay/session`, where the Worker runs `siteverify` and sets a short-lived HMAC-signed `HttpOnly; Secure; SameSite=Strict` cookie. Browsers send cookies on same-origin WebSocket handshakes from workers, so `wispBackend` and unkernel need no changes. Before upgrading the WebSocket or relaying, the Worker checks the cookie and applies the `[[ratelimits]]` binding per IP.
3. **Add a cost kill switch.** Cloudflare has no hard spend cap. Add a Worker env var (or a KV flag) that refuses `/_relay/wisp` before the upgrade, and set billing alerts. The rate-limit binding counts requests, not bytes, so a gated user can still move a lot of data over one connection. Per-connection byte or time caps have to come from the Wisp server's config. Check that this is possible before choosing the server package.
4. **DO billing question (010221 §3.1).** My understanding: if the DO returns `container.getTcpPort(port).fetch(request)` directly, the runtime proxies the WebSocket and the DO's JS never sees the messages. In that case per-message DO request billing should not apply, and the cost is DO duration while the socket is open, which one instance stays within on the included allowance. **This was not verified against current Cloudflare docs.** Confirm it in the Layer 2 spike by checking DO request counts after a large `git clone`. Container egress is the cost that matters.
5. **`/_relay/pkg` only works over plain HTTP.** `fetchRoutes` answers only port 80 `GET`/`HEAD`. The guest must point apk repositories, the npm `registry` and the pip `index-url` at `http://` hosts. pip's simple index links to `https://files.pythonhosted.org`, so those downloads go through Wisp unless the Worker rewrites the links. npm's default `replace-registry-host` handles tarball URLs. apk signatures, npm integrity checks and pip hashes keep this safe. This matches item 4 of the Layer 0 list in 301821. Measure it before building any rewriting.
6. **COOP/COEP interactions.** `require-corp` can break the Turnstile iframe as well as third-party Markdown images. If cross-origin isolation is adopted, evaluate `COEP: credentialless` and test it on WebKit/iOS together with Turnstile. Do not commit to this before the Layer 1 measurements show that the latency gain matters.
7. **Service Worker.** The fix that 301821 asked for is still needed. `sw.ts` treats every same-origin GET as cache-first, and `res.ok` is true for `206`, so `cache.put` rejects (unhandled) and a cached full body can answer a Range request. Exclude `/distros/` from the SW (pass it to the network), the same way `/_relay/` is excluded.

## Order of work on `main` (one correction)

010221's Layer 0 step 2 deletes just-bash (`src/worker/shell/*`, `pty.ts`) **before** the Linux slice works. That leaves `main` without a shell, which goes against "never trade a working product for unfinished complexity". Pausing deploys hides the breakage but does not fix it. Instead:

1. Commit the submodule and the notes now. Switching `deploy` to `workflow_dispatch` is still sensible as a safety net. (`f153386` already went through the auto-deploy, which is harmless because it only changed docs.)
2. Build `linux-runtime` next to the existing providers until it passes 010206's Layer 0 acceptance test.
3. Swap the Cordis rows and delete just-bash, `isomorphic-git`, `packPythonWheels()` and `/_relay/git/*` **in the same change**. No toggle and no dual path is left behind.

## Filesystem plan sanity check (010221 open task 4)

The plan is consistent with 010206, with one reservation. **"Reject Node-in-guest" was decided without measurement.** 010206 ends by naming that exact question as the next decision. The guest image will include Node anyway (agents need `npm`/`node`), so the real cost is the RSS and start time of one resident process, not the image size. Measure a Node `dsh-fsd` prototype that reuses upstream fs mechanics against the C/Zig one in Layer 0 (RSS, cold start, RPC p50/p99 under load), then decide. A static C/Zig daemon means reimplementing confinement and edit semantics in a new language and toolchain. That is the larger long-term entity unless the numbers rule Node out.

The other points in 010206 are covered: bind mounts rather than symlinks, the explicit spill/scratch/office output roots, and patching sync call sites only when the logger finds them.

## Current state

| File / Path | State |
|---|---|
| `main` (`origin/main`) | At `f153386`, checked out. Auto-deploy on push is still enabled. |
| `just-bash` (`origin/just-bash`) | Preserved at `59cf8ee` |
| `.gitmodules` & `vendor/unkernel` | Staged at `3ef745b`, not committed |
| `vendor/deepseek-harness` | Existing working-tree patches, unchanged |
| `010206-…`, `010221-…`, `010225-…` (this note) | Untracked |
| `src/edge/worker.js` | Unchanged: `/_relay/fetch` and `/_relay/git/*` are still open to forged `Origin` |
| `src/sw/sw.ts` | Unchanged: the `206` / Range handling bug is still present |

## Key decisions

| Decision | Rationale |
|---|---|
| Cloudflare-only stack with Containers for Wisp: **accepted** | Single deploy and no VPS. A plain Worker cannot reach Cloudflare IPs. |
| The stack does **not** block Layer 0 | Layer 0 is offline. Grow in layers. |
| Distro images served from R2 behind the Worker only, added when first deployed | One path. Images with the toolchain will exceed 25 MiB. `openHttpDisk` already uses Range. |
| No Cache API, no Worker SSRF blocklist, no idle-ping choreography, no sharding, no UDP | Speculative, or does nothing in that location |
| The Turnstile cookie gate, rate limit and kill switch ship with `/_relay/wisp` and also cover `/_relay/fetch` | Otherwise the deployment is an open proxy on the production account from day one |
| One Wisp server package and config, locally and in the Container | Parity, and no second implementation |
| just-bash is deleted in the same change that swaps in `linux-runtime`, not before | `main` must keep working |
| Node vs C/Zig `dsh-fsd` is decided by Layer 0 measurement | The rejection had no data. Node is in the image anyway. |

## Open tasks for the next agent

1. Commit `.gitmodules`, `vendor/unkernel` and the three untracked notes. Switch `deploy` in `.github/workflows/ci.yml` to `workflow_dispatch`.
2. Start Layer 0 immediately, in the order above. It does not depend on any Cloudflare decision. Build `linux-runtime` next to just-bash and run 010206's acceptance test 1. Prototype `dsh-fsd` in both Node and C/Zig, and record RSS, cold start and RPC p50/p99 when idle and under load.
3. Layer 2 spike (later): one Container instance running the shared Wisp server, the cookie gate, a large `git clone`, then record DO request counts, Container CPU, RAM and egress, and the behaviour of an idle ssh session.

## Blockers

None. The Cloudflare review is done, and Layer 0 can start.

## Suggested next step

Do open task 1 (commit and switch deploy to manual), then begin the Layer 0 vertical slice: UP unkernel, local Alpine, `dsh-fsd` prototype(s), `node-fs-router.ts`, `linux-runtime` and the sync-call logger, against 010206's acceptance test 1.
