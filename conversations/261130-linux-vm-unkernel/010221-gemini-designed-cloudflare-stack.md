# Handoff Note — 010221 · gemini · designed-cloudflare-stack

## Inherited context

- Thread: `conversations/261130-linux-vm-unkernel/` (see prior baseline `301821-gemini-synthesized-linux-architecture.md` and GPT's packed web filesystem audit `010206-gpt-reviewed-filesystem-boundary.md`).
- Guiding principles (`AGENTS.md`): simplest long-term implementation, no speculative abstractions or backward-compatibility fallbacks, grow in layers, reuse existing libraries, minimal upstream patches to `vendor/deepseek-harness`.
- Branch & repository baseline locked in this session:
  - Previous `main` (`59cf8ee`, `just-bash` era) was preserved untouched on branch `just-bash` (`origin/just-bash`).
  - `linux` (`f153386`) was fast-forwarded into `main` (`origin/main`) and deleted. Linux VM is now the primary direction on `main`, and all `just-bash`-era workarounds will be dropped cleanly.
  - `pithings/unkernel` was added as a Git submodule at `vendor/unkernel` pinned to `v0.3.0-261130-3ef745b` (`3ef745b`, staged alongside `.gitmodules`, not yet committed).

## Work done this session

- [x] Promoted `linux` to `main` and backed up the previous `main` to `just-bash` (local + `origin`).
- [x] Added `vendor/unkernel` submodule pinned to `v0.3.0-261130-3ef745b` (staged, ready to commit).
- [x] Audited `vendor/unkernel` UP vs. SMP kernel packaging & single-core performance (`kernel.md`, `smp.md`, `kpatch.ts`, `load.ts`, `worker-shared.ts`, `worker-serve.ts`, `kwemu.md`).
- [x] Audited `dsh-browser` and `vendor/deepseek-harness` for direct `node:fs` callers bypassing `ctx.fs`, then reviewed GPT's exhaustive audit (`010206-gpt-reviewed-filesystem-boundary.md`).
- [x] Inventoried all `just-bash`-era workarounds to drop vs. browser-host components to keep (`sharp.ts`, `libreoffice-kit.ts` / `reamkit`, `account-bridge.ts`, `cors-proxy.ts`, `sandbox-eval.ts`, minimal `opfs-mirror.ts`).
- [x] Audited `vendor/unkernel/web/src/wterms.ts` to align terminal UX smoothness with `unkernel.dev`.
- [x] Designed the **sitewide Cloudflare serving stack** (Workers + Static Assets + Containers + Durable Objects + R2 + Cache API + Turnstile/Rate Limiting) for Claude's review.

---

## Sitewide Cloudflare Serving Stack (for Claude Review)

**Goal**: Run the entire `dsh-browser` production stack (`https://dsh.1919114.xyz/`) on **Cloudflare** from a single repository and `wrangler.toml`, eliminating traditional VPS management while giving the Linux VM full unrestricted outbound TCP/UDP internet access.

### 1. Service Inventory & Responsibilities

| Cloudflare Service | Role in `dsh-browser` | Why This Service / Key Configuration |
|---|---|---|
| **Cloudflare DNS & Custom Domain** | Hosts `dsh.1919114.xyz` (TLS termination, HTTP/2 & HTTP/3, DDoS protection) | Already wired in `wrangler.toml` (`routes = [{ pattern = "dsh.1919114.xyz", custom_domain = true }]`). |
| **Cloudflare Workers Static Assets (`[assets]`)** | Serves the small, fast-changing PWA app shell (`dist/`): `index.html`, JS/CSS bundles, `sw.js`, `manifest.webmanifest`, `dist/dsh-browser/*`, `dist/vfs/*` | Edge-cached globally and deployed atomically with each Worker release; `dist/_headers` attaches `Cache-Control` (and optional `COOP`/`COEP`/`CORP` headers if we enable `SharedArrayBuffer`). Keeping heavy binaries out of `[assets]` keeps deployments fast and well under Worker asset limits. |
| **Cloudflare R2 (+ Custom Domain / CF CDN)** | **Primary store for all large immutable artifacts**: stripped UP `unkernel.wasm` (~11.5 MiB), base distro `.erofs` images, and **pre-built environment `.erofs` layers** (e.g. Python/Office, Node, common dev toolchains), addressed by content hash | Zero egress fees; no 25 MiB per-file limit; native HTTP `206 Partial Content` Range support; HTTP/2 & HTTP/3 multiplexing allows **parallel web fetch** of `unkernel.wasm`, base `.erofs` prefetch, and optional environment `.erofs` layers simultaneously (either directly via an R2 custom domain with `Access-Control-Allow-Origin` + `Cross-Origin-Resource-Policy: cross-origin` + `immutable`, or via `/r2/*` Worker proxy). |
| **Cloudflare Workers (`src/edge/worker.js`)** | Same-origin HTTP gateway & security gatekeeper for `/_relay/*` and `/oauth/callback` | Handles: (1) `/_relay/platform/*` & `/_relay/harness/*` (DeepSeek OAuth/account bridge); (2) `/_relay/fetch` (LLM API CORS proxy, with SSRF private-IP blocking added); (3) `/_relay/pkg/*` (stateless allowlisted HTTP proxy + Cache API for OS/npm/PyPI package repos); (4) `/_relay/wisp` (auth/Turnstile/rate-limit gatekeeper forwarding WebSocket upgrades to the Wisp Container). Removes legacy `/_relay/git/*`. |
| **Cloudflare Containers + Durable Objects** | Runs the **Wisp server** (e.g., `epoxy` / `wisp-server-rs` / `wisp-server-node`) powering `/_relay/wisp` for arbitrary guest Linux TCP/UDP (git over HTTPS/SSH, `curl`, APIs, `npm`, `pip`) | Plain Workers (`cloudflare:sockets`) **block Cloudflare's own IPs** (breaking `registry.npmjs.org`, `api.openai.com`, `api.anthropic.com`, etc.) and have 6-socket limits. Containers have normal outbound internet TCP. Configured with **`sleepAfter` (e.g., `'5m'`)** so it scales to zero when idle — matching `unkernel`'s lazy `wispBackend` (`net-wisp.ts:236`). |
| **Cloudflare Cache API (`caches.default`)** | Edge caching inside `src/edge/worker.js` for `/_relay/pkg/*` (and optionally `/distros/*` chunks) | Offloads read-only package downloads (`dl-cdn.alpinelinux.org`, `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`) from Wisp so bulk installs don't burn Container egress, Container CPU, or Durable Object WebSocket message counts. |
| **Cloudflare Turnstile + Worker Rate Limiting** *(Layer 2 abuse control)* | Protects `/_relay/wisp` and `/_relay/fetch` from being abused as an open proxy | `Origin` header alone is spoofable by non-browser scripts. Gate `/_relay/wisp` WebSocket upgrades with Turnstile (or short-lived signed session token minted after Turnstile verification) + per-IP rate limits, plus hard egress blocks inside the Wisp container (RFC1918, loopback, link-local, metadata IPs `169.254.169.254`, port 25). |

### 2. Route Map & Artifact Split

```text
# Main origin (dsh.1919114.xyz)
GET  /*                       → Workers Static Assets (`dist/` app shell + `dist/_headers`)
GET  /oauth/callback          → Worker (`CALLBACK_PAGE`, same-origin BroadcastChannel)
*    /_relay/platform/*       → Worker → https://platform.deepseek.com/*
*    /_relay/harness/*        → Worker → https://harness.deepseek.com/*
*    /_relay/fetch?url=...    → Worker → LLM API CORS proxy (add SSRF IP/DNS blocklist)
GET  /_relay/pkg/<repo>/*     → Worker + caches.default → strict allowlist (Alpine/npm/PyPI) for unkernel `fetchRoutes`
WS   /_relay/wisp             → Worker (Turnstile + rate limit) → Durable Object → Cloudflare Container (Wisp server)

# Large immutable VM artifacts (Cloudflare R2 public custom domain, e.g. assets.1919114.xyz, OR /distros/* via Worker → R2)
GET  /kernels/unkernel-<hash>.wasm         → R2 (immutable, CORS + CORP: cross-origin)
GET  /distros/<base>-<hash>.erofs          → R2 (206 Partial Content, KWDISTRO prefetch header, immutable)
GET  /layers/<env>-<hash>.erofs            → R2 (pre-built common environment layers, 206 Partial Content, parallel fetch)
```

> **Note on composable `.erofs` environment layers**: `unkernel` can attach multiple read-only `HttpBase` `.erofs` block devices in parallel (`distro` + extra read-only `disks`). However, stacking two independent `.erofs` images into root `overlayfs` `lowerdir` **cannot merge OS package databases** (`/lib/apk/db/installed` or `/var/lib/dpkg/status` — the higher layer masks the lower). For Claude to evaluate:
> - **Option 1 (Self-contained `/opt/<env>` `.erofs` layers)**: Each optional environment layer mounts read-only at `/opt/<env>` (e.g., `/opt/python`, `/opt/node`, `/opt/tools`) and prepends `/opt/<env>/bin` to `PATH`. Composable in any combination, zero package-DB conflict, zero OPFS quota spent, lazy Range-fetched from R2 in parallel.
> - **Option 2 (Stacked `overlayfs` lower layers without package-DB overlap)**: Same idea via `lowerdir=/kw/layer:/mnt/env1:/mnt/env2:/kw/distro`, restricting environment layers to paths outside `/lib/apk/db` & `/var/lib/dpkg` (e.g. `/usr/local` or `/opt`).
> - **Option 3 (Monolithic pre-baked root `.erofs` per environment profile)**: Single root `.erofs` per preset on R2; clean package DB, and `KWDISTRO` prefetch + lazy Range still avoids downloading unused blocks.

### 3. Cost, Limits & Known Caveats to Stress-Test

1. **Plan & Pricing (Workers Paid — $5/mo base)**:
   - Included monthly Container quotas: 375 vCPU-minutes, 25 GiB-hours RAM, 200 GB-hours disk, 500 GB–1 TB egress; overage ~$0.009/GiB-hr RAM, $0.072/vCPU-hr, $0.025–0.05/GB egress.
   - **Important check for Claude**: Durable Object WebSocket billing! Does forwarding raw Wisp binary frames through a Container's Durable Object (`getTcpPort().fetch(request)`) incur per-WebSocket-message Durable Object request charges, or does `tcpPort` proxying bypass per-message DO billing? If every 16–64 KiB Wisp frame counts as a DO request, high-throughput Wisp traffic (e.g., `git clone` of a big repo) could rack up DO request volume unless `fetchRoutes` (`/pkg/*`) handles bulk packages and Wisp coalesces frames (`MAX_PACKET = 64 KiB` in `net-wisp.ts:62`).
2. **100-second Cloudflare WebSocket idle timeout vs. `sleepAfter`**:
   - Cloudflare drops silent proxied WebSockets after ~100 s.
   - Design: the Wisp server inside the Container should send WebSocket `ping` frames (~30 s) **only while ≥ 1 guest TCP stream is open**. When 0 streams are open, stay silent so Cloudflare drops the idle socket and `sleepAfter` scales the Container to zero (`wispBackend` reconnects lazily on the next guest `connect()`).
3. **Container cold start (1–3 s)**:
   - Well within `unkernel`'s `HANDSHAKE_TIMEOUT_MS = 10000` (`net-wisp.ts:61`), and `fetchRoutes` (`/pkg/*`) has zero cold start.
4. **Routing topology / Container instance pooling**:
   - Should `/_relay/wisp` route all users in a region to a small pool of shared Container instances (e.g., fixed shard keys or per-colo DO names) rather than 1 Container per user tab? A single 256 MiB Rust/Node Wisp container can easily multiplex hundreds of lightweight Wisp connections, minimizing cold starts and RAM-hours — whereas 1 Container per tab would multiply RAM-hours and cold-start latency.
5. **100 MiB outbound HTTP body limit & UDP**:
   - Verify whether Cloudflare Containers support raw outbound **UDP** (for DNS/QUIC/WireGuard inside Wisp) or TCP-only, and verify whether `getTcpPort().fetch()` imposes any stream/body limit on long-lived WebSocket tunnels (not just HTTP request bodies).
6. **Local dev & CI parity**:
   - `scripts/serve.mjs` keeps local dev and Playwright E2E 100% independent of Cloudflare (serving `dist/`, `handleRelay`, `/_relay/pkg/*`, and an embedded `wisp-server-node` at `/_relay/wisp`).

---

## Converged Linux VM Architecture (Current Design Baseline)

Agreed with user in this session (combining `301821` + GPT's `010206` audit + `AGENTS.md` simplification):

1. **Kernel & Transport**:
   - **UP (single-core) kernel** as baseline (`withoutSmpPatch()` strips ~2 MiB from `unkernel.wasm`, keeps `WebAssembly.compileStreaming()`, avoids SMP's 20–90% syscall/fork overhead and +100 MiB/CPU RAM penalty on 1 core). Never run SMP pinned to `cpus: 1`.
   - Start with **Alpine** (smallest footprint for iOS Jetsam, fast local iteration); only revisit Debian if real Layer 1/2 usage hits musl friction.
   - Evaluate `COOP: same-origin` + `COEP: require-corp` in Layer 0/1 (unlocks `unkernel`'s `shared` Host→Guest vsock ring even on the UP kernel, cutting busy-guest Host→Guest latency from ~20 ms to ~0.6 ms; OAuth via `account-bridge.ts` survives COOP, main risk is third-party `<img>` in Markdown).
2. **Filesystem Boundary (incorporating GPT's `010206` audit)**:
   - **One guest FS service (`dsh-fsd`), two host interfaces, plus minimal upstream patches**:
     - Bind-mount (not symlink!) three canonical roots on OPFS `ext4` `/data`: `/workspaces` (`/data/workspaces`), `/dsh/home/attachments` (`/data/attachments`, exposed read-only to agent tools via `bwrap`), and `/tmp/dsh-guest` (`/data/tmp`, configured in `cordis.patch.yml` for `spill-local`, `office-kit` outputs, and `workspace-changes` scratch).
     - **`dsh-fsd`**: tiny static C/Zig binary (~1–2 MiB RSS, ~1 ms start) providing low-level atomic primitives (`resolve`, `stat`/`lstat`, `list`+`stat`, `read`, version-checked `writeAtomic`, `mkdir`, `rename`, `unlink`, `link`, `openat2` confinement, single-dir `inotify`). **Reject Node-in-guest** (too heavy for iOS Jetsam & boot time); reuse `@deepseek-ai/dsh-fs-patch` on the host side.
     - **`src/worker/vm/`**: `fs-client.ts` + `node-fs-router.ts` (routes async `node:fs/promises` + `createReadStream` for the 3 guest roots) + `linux-runtime` (replaces `fs-sandbox`, `subprocess-local`, `sandbox-local`).
     - **Minimal upstream patches** (`patches/deepseek-harness.patch`): patch only genuine async-boundary blockers surfaced by Layer 0's sync-call logger (e.g., `plugin-reference.ts` `realpathSync`, configurable `workspace-changes` scratch root if needed).
3. **Terminal UX (`unkernel.dev` parity)**:
   - Raw PTY over `kwtty` (`detachable: true`), 64 KiB pre-open input buffer, always-drain output loop yielding every 16 ms / 256 KiB, immediate `resize()`/`SIGWINCH` forwarding to upstream `ui-sidebar-terminal` (`xterm.js`).
4. **JustBash Cleanup on `main`**:
   - Drop `src/worker/shell/*`, `src/worker/pty.ts`, nested shell-worker role in `src/worker/main.ts`, `just-bash`, `isomorphic-git`, `packPythonWheels()`, and `/_relay/git/*`.
   - Keep `sharp.ts`, `libreoffice-kit.ts` (`reamkit`), `account-bridge.ts`, `cors-proxy.ts`, `sandbox-eval.ts`, and slimmed `opfs-mirror.ts` (`dsh-meta-v1/`).
5. **CI & Deploy Safety**:
   - Pause automatic production deploys on `main` in `.github/workflows/ci.yml` (switch `deploy` to manual `workflow_dispatch`) until Layer 2 parity is ready.

---

## Current state

| File / Path | State |
|---|---|
| `just-bash` (`origin/just-bash`) | Preserved at `59cf8ee` (untouched pre-Linux `main`) |
| `main` (`origin/main`) | Fast-forwarded to `f153386` (checked out) |
| `.gitmodules` & `vendor/unkernel` | Staged (added submodule at `v0.3.0-261130-3ef745b` / `3ef745b`, not yet committed) |
| `vendor/deepseek-harness` | Existing working-tree patches (unchanged) |
| `conversations/261130-linux-vm-unkernel/010206-gpt-reviewed-filesystem-boundary.md` | Untracked (GPT filesystem boundary audit) |
| `conversations/261130-linux-vm-unkernel/010221-gemini-designed-cloudflare-stack.md` | **New** (this handoff note, untracked) |

---

## Open tasks for the next agent

### 1. Claude Review Focus (Immediate Next Step)
Ask Claude to critically review the **Sitewide Cloudflare Serving Stack** above—specifically:
1. **Cloudflare Containers + Durable Objects for `/_relay/wisp`**:
   - Verify DO WebSocket billing, `getTcpPort().fetch()` WebSocket proxying behavior, outbound UDP support (or TCP-only implications for Wisp), and Container instance pooling (shared shard vs. per-session).
   - Challenge whether `Containers` + `sleepAfter` + 100 s WS idle timeout has hidden failure modes compared to a single small VPS or Fly.io node for Wisp.
2. **Abuse / Open-Proxy Threat Model**:
   - Stress-test the `/_relay/wisp`, `/_relay/pkg/*`, and `/_relay/fetch` security boundaries (Turnstile token flow for WebSockets, SSRF DNS rebinding inside Wisp Container vs. Worker, egress cost-explosion cap / kill switch).
3. **R2-First Large Artifacts + Layered `.erofs` + Service Worker (`src/sw/sw.ts`)**:
   - Evaluate hosting all large immutable artifacts (`unkernel.wasm`, base `.erofs`, and pre-built environment `.erofs` layers) on **R2** via a custom domain (direct CDN edge + parallel HTTP/2/3 Range fetches, zero Worker invocation cost per 256 KiB chunk!) vs. proxying through the Worker.
   - Review the composable `.erofs` layering model (`/opt/<env>` read-only mounts vs. `overlayfs` lower layers vs. monolithic preset images) — especially package-DB isolation, `KWDISTRO` prefetch headers, and `sw.ts` / OPFS offline caching for `206 Partial Content` + `COOP`/`COEP` (`CORP: cross-origin`).
4. **Sanity-check the simplified filesystem plan** (`dsh-fsd` static binary + host `@deepseek-ai/dsh-fs-patch` + `node-fs-router.ts` + minimal upstream patches) and confirm we aren't overlooking anything from `010206`.

### 2. Layer 0 Execution (Once Claude Review Is In)
1. Commit `.gitmodules`, `vendor/unkernel`, the two new handoff notes (`010206`, `010221`), and switch `deploy` in `.github/workflows/ci.yml` to manual `workflow_dispatch`.
2. Strip `just-bash` workarounds (`src/worker/shell/*`, `src/worker/pty.ts`, `packPythonWheels()`, `/_relay/git/*`).
3. Build and run the Layer 0 vertical slice (UP `unkernel` + local Alpine + minimal `dsh-fsd` + `node-fs-router.ts` + `linux-runtime` + sync-call logger) against GPT's acceptance test (`010206` Open Task #1).

---

## Key decisions

| Decision | Rationale |
|---|---|
| `just-bash` backed up; `main` is now Linux VM | Clean break with zero compatibility toggles or dual-engine paths on `main` (`AGENTS.md`). |
| `vendor/unkernel` added as Git submodule (`v0.3.0-261130-3ef745b`) | Makes kernel, SDK, and `web/` source directly inspectable in-repo across all agents. |
| UP kernel baseline (`withoutSmpPatch()`), never SMP on 1 core | SMP on 1 core is 20–90% slower on syscalls/fork, ~7% slower on memory loops, and costs +100 MiB/CPU when adding cores. |
| Sitewide Cloudflare serving stack (Workers + `[assets]` + R2-first for large artifacts/layers + Containers + Cache API + Turnstile) | Eliminates VPS ops, keeps single-origin deployment in `wrangler.toml`, puts all large immutable binaries (`unkernel.wasm`, base `.erofs`, pre-built environment `.erofs` layers) on R2 for zero-egress parallel HTTP Range fetches with no 25 MiB cap, avoids `cloudflare:sockets` CF-IP blocks via Containers, and scales Wisp to zero via `sleepAfter`. |
| Reject Node-in-guest for `dsh-fsd`; use tiny static C/Zig daemon + host `@deepseek-ai/dsh-fs-patch` + minimal upstream patches | Keeps guest RSS & boot time within iOS Jetsam limits while honoring `AGENTS.md` (minimal upstream patches rather than reimplementing diff/patch or complex host shims). |
| Bind-mount `/workspaces`, `/dsh/home/attachments`, `/tmp/dsh-guest` instead of symlinks | Preserves canonical `realpath` across `workspaceRegistry`, `sandbox`, and session headers (`010206`). |
| Pause auto-deploy on `main` during Layer 0–1 | Prevents breaking live `dsh.1919114.xyz` while replacing `just-bash` with Linux VM. |

## Blockers

- Waiting for **Claude's architectural review** of the sitewide Cloudflare serving stack (especially Containers/DO WebSocket billing, instance pooling, UDP/timeout behavior, and abuse/SSRF controls) before locking Layer 2 infrastructure and starting Layer 0 commits.

## Suggested next step

Have Claude read this handoff note (`010221-gemini-designed-cloudflare-stack.md`) together with `010206-gpt-reviewed-filesystem-boundary.md`, `wrangler.toml`, `src/edge/worker.js`, and `src/sw/sw.ts` to critique the sitewide Cloudflare serving stack (especially Containers + DO WebSocket metering, pooling, timeouts, and abuse protection), then proceed directly to Layer 0.
