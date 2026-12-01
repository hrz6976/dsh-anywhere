# Handoff Note — 011135 · gemini · completed-layer2-cloudflare-stack

## Inherited context

- Thread: `conversations/261130-linux-vm-unkernel/` (continuing from `011118-gemini-completed-linux-cutover.md`, commit `0257208`).
- Prior commits on `main` (local, unpushed):
  - `72f2440`: `chore(linux): add unkernel submodule, gate prod deploy, and archive design reviews`
  - `8a2f472`: `feat(vm): add Layer 0.1 unkernel UP boot, Range serving, SW bypass, and OPFS persistence E2E`
  - `978b464`: `feat(vm): add Layer 0.2 static C dsh-fsd daemon, vsock fs-client, and Playwright benchmarks`
  - `f4fa73c`: `feat(vm): add Layer 0.3a routed node:fs/promises bridge, libreoffice-kit routing, and sync-call logger`
  - `0f9a8dc`: `feat(vm): add Layer 0.3b @dsh-browser/linux-runtime Cordis plugin (fs, subprocess, sandbox)`
  - `d863577`: `feat(vm): add Layer 0.4 pre-baked Alpine EROFS builder, baked dsh-fsd, and full bwrap EROFS E2E`
  - `0257208`: `feat(vm): complete Layer 1 Linux VM cutover and remove just-bash, isomorphic-git, and pyodide`

## Work done this session (Layer 2 — All-Cloudflare Serving Stack, Wisp Networking, R2 Distros, UX Polish & Cloudflare Test Fixtures)

- [x] **Shared Wisp v1 TCP-only server (`src/edge/wisp-server.mjs`)**:
  - Installed `@mercuryworkshop/wisp-js@0.5.4` and configured built-in security policies once in `configureWispOptions()`: `allow_private_ips: false`, `allow_loopback_ips: false`, `allow_udp_streams: false`, `allow_tcp_streams: true`, `port_blacklist: [25, 465, 587]`, `stream_limit_per_host: 64`, `stream_limit_total: 256`, `wisp_version: 1`.
  - Wired the exact same module into local `scripts/serve.mjs` (enforcing browser `Origin` and `WISP_DISABLED=1` kill switch) AND Cloudflare Container `container/wisp/server.mjs` + `container/wisp/Dockerfile`.
- [x] **All-Cloudflare Worker + R2 + Container (`src/edge/worker.js`, `wrangler.toml`, `scripts/pack-dist.ts`, `.github/workflows/ci.yml`)**:
  - Added `/_relay/pkg/<repo>/<path>` stateless allowlisted streaming HTTP proxy (`alpine`, `npm`, `pypi`, `pypi-files`; `GET`/`HEAD` only; forwards `Range`/`If-*` headers; no Cache API).
  - Added `/_relay/wisp/` edge handler enforcing `env.WISP_DISABLED === '1'` kill switch, `resolveAccess()` Origin check, and `Upgrade: websocket` (`426` otherwise), forwarding into single named `WispContainer` Durable Object (`env.WISP.idFromName('wisp')`).
  - Added `serveR2Distro()` for `/distros/*` backed by Cloudflare R2 (`env.DISTROS`, full `200`, `HEAD`, and `206 Partial Content` Range streaming with `Accept-Ranges: bytes`, `ETag`, `Cache-Control: immutable`).
  - Emitted `dist/.assetsignore` (`distros/`) in `scripts/pack-dist.ts` so `wrangler deploy` excludes the 76.89 MiB `dist/distros/alpine.erofs` from `[assets]` (25 MiB limit), and updated `.github/workflows/ci.yml` `deploy` job to upload `alpine.erofs` to R2 before `wrangler deploy`.
  - Upgraded `wrangler` to `4.169.1` (supporting `[[containers]]` with `instance_type = "lite"`) and verified `npx wrangler deploy --dry-run --containers-rollout=none`.
- [x] **Guest networking & UX polish (`src/worker/vm/boot.ts`, `src/page/bootstrap.ts`, `plugins/browser-workspace/src/client.tsx`)**:
  - Wired `net: { kind: 'net', backend: { kind: 'wisp', servers: [wispUrl], routes: { 'dl-cdn.alpinelinux.org', 'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org' } } }` in `bootOnce()` whenever a relay is configured.
  - Added friendly `DiskInUseError` multi-tab lock messaging in `bootOnce()`.
  - Updated `src/page/bootstrap.ts` `pagehide` handler: calls `api.vmStop()` when `event.persisted` (bfcache) to release the OPFS `SyncAccessHandle` lock cleanly, and `api.flush()` otherwise.
  - Updated `plugins/browser-workspace/src/client.tsx`: displays Linux VM status in Settings → General → Data (`StorageRow`) and renders a dismissible `UnsupportedBrowserModal` in `shell.overlay` only when `vmStatus().support.ok === false` (citing Chrome/Edge 137+, Firefox 153+, Safari / iOS 27+).
- [x] **Comprehensive Cloudflare & network test suites**:
  - Installed `vitest@^4.1.0` and `@cloudflare/vitest-plugin@1.10.1` (`npm run test:cloudflare`, wired into CI `build` job).
  - `tests/cloudflare/worker.test.ts` (runs inside real `workerd` via `vitest.cloudflare.config.ts`): tests R2 `/distros/*` Range streaming (200, HEAD, 206 `KWDISTRO` header, 206 EROFS superblock magic, suffix range, 404, 405, traversal 400), `/_relay/*` Origin/CORS + header scrubbing + `/_relay/pkg/*` + legacy `/_relay/git/*` 404, `/_relay/wisp/` kill switch/Origin/426/DO routing, `[assets]`, and loopback-only `/oauth/callback`.
  - `tests/cloudflare/wisp-container.test.ts` (live Node test): spawns `container/wisp/server.mjs` and tests real Wisp v1 binary WebSocket framing (`CONTINUE` handshake, loopback `127.0.0.1` SSRF refusal verified against a live local TCP probe, `169.254.169.254` and `10.0.0.1` blocking, SMTP port 25 blocking, UDP stream rejection, Origin allowlist, and `WISP_DISABLED=1`).
  - `tests/vm-net.spec.ts` (Playwright Chrome + WebKit): tests `/_relay/pkg/*`, guest `curl https://example.com` over `/_relay/wisp/`, guest plain-HTTP `fetchRoute`, and Wisp SSRF blocking from inside the browser Linux VM.

## Verification results

- `npm run typecheck`: **PASS**
- `npm run build`: **PASS** (`worker.js` 3.16 MB, `dist/.assetsignore` emitted)
- `npm run test:cloudflare`: **10 passed (637 ms)** across `cloudflare-worker` (`workerd`, 7 tests) and `wisp-container` (live Node Wisp server, 3 tests).
- `npx wrangler deploy --dry-run --containers-rollout=none`: **PASS** (`154 assets`, `env.WISP`, `env.DISTROS`, `env.ASSETS`, `env.WISP_DISABLED`, `dsh-browser-wispcontainer`).
- `npx playwright test tests/vm-net.spec.ts tests/e2e.spec.ts --project chrome --grep "Layer 2|curl|python" --workers=1`: **3 passed (1.0m)** — real Alpine `curl` HTTPS, full `python` suite (`numpy`, `openpyxl`, `docx`, `pptx`, `pypdf`, `urllib`, `requests`, `pip install tabulate`), `/_relay/pkg/*`, and Wisp SSRF blocking.
- `npx playwright test tests/vm-net.spec.ts tests/vm-acceptance.spec.ts tests/e2e.spec.ts --grep "Layer 2|Acceptance|boot|settings" --workers=2`: **7 passed, 1 skipped (Chrome-only Acceptance on WebKit), 0 failed (51.0s)** — including `vm-net.spec.ts` on **WebKit iPhone 13 (6.2s)**.

## Current state

| File | Change |
|---|---|
| `src/edge/wisp-server.mjs`, `src/edge/wisp-server.d.mts` | Shared `@mercuryworkshop/wisp-js/server` config & upgrade handler |
| `container/wisp/server.mjs`, `container/wisp/Dockerfile` | Cloudflare Container Wisp entrypoint reusing `src/edge/wisp-server.mjs` |
| `scripts/serve.mjs` | Mounted `handleWispUpgrade` on local server `upgrade` event |
| `src/edge/worker.js`, `src/edge/worker.d.ts`, `wrangler.toml` | Added `/_relay/pkg/*`, `/_relay/wisp/` + `WispContainer` DO, R2 `/distros/*` Range handler, `WISP_DISABLED` kill switch |
| `scripts/pack-dist.ts`, `.github/workflows/ci.yml` | Emitted `dist/.assetsignore` (`distros/`); added `npm run test:cloudflare` + R2 upload step before `wrangler deploy` |
| `src/worker/vm/boot.ts`, `src/page/bootstrap.ts`, `plugins/browser-workspace/src/client.tsx` | Wired guest `net` (`wisp` + `fetchRoutes`), `DiskInUseError` messaging, `pagehide(persisted)` bfcache OPFS unlock, VM status & non-JSPI modal |
| `vitest.cloudflare.config.ts`, `tests/cloudflare/*`, `tests/vm-net.spec.ts`, `playwright.config.ts`, `package.json`, `package-lock.json` | Added Cloudflare Workers (`workerd`) + Wisp container Vitest suites + browser network E2E |
| `conversations/261130-linux-vm-unkernel/011135-gemini-completed-layer2-cloudflare-stack.md` | This handoff note |

## Open tasks before production deploy

1. Create the Cloudflare R2 bucket `dsh-browser-distros` once in the Cloudflare account (`npx wrangler r2 bucket create dsh-browser-distros`) and verify Cloudflare Containers is enabled on the account.
2. Push `main` (currently 8 local commits ahead of `origin/main`) when ready, then trigger the manual `workflow_dispatch` `deploy` job in GitHub Actions (and verify DO request counts / Container egress on a live `git clone`, per `010225`).
3. Optional hardening (deferred for demo scope): add invisible Turnstile + HMAC `HttpOnly` cookie session gate + `[[ratelimits]]` on `/_relay/wisp/` and `/_relay/fetch` before opening publicly beyond demo use.

## Key decisions

| Decision | Rationale |
|---|---|
| Plain ES class `WispContainer` without `cloudflare:workers` import | Keeps `src/edge/worker.js` directly importable in Node (`scripts/serve.mjs`) while natively satisfying Cloudflare Durable Objects + `ctx.container`. |
| Exclude `distros/` via `dist/.assetsignore` + serve `/distros/*` from R2 | Single serving path per `010225` Cut #1; avoids the 25 MiB Workers `[assets]` cap for our 76.89 MiB pre-baked `alpine.erofs`. |
| Test Cloudflare stack via `@cloudflare/vitest-plugin` (`workerd`) + live Node Wisp container test | Validates real R2 Range semantics, Durable Object routing, `[assets]`, Origin/kill-switch gates, and Wisp v1 binary framing/SSRF/SMTP/UDP rules locally and in CI without requiring a Docker daemon. |

## Blockers

- None. All 8 commits on `main` are local and unpushed as requested.

## Suggested next step

Review the 8 local commits on `main` (`git log origin/main..HEAD`), push when ready, create R2 bucket `dsh-browser-distros`, and trigger the manual `deploy` workflow in GitHub Actions.
