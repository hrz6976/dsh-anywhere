# Handoff Note — 091405 · gemini · ported-netstack-tailscale

## Inherited context

Continuing `conversations/261209-tailscale-network-remote/`. Prior notes:
- `conversations/261209-tailscale-network-remote/091304-gemini-built-ts-wasm.md` (Phase 0, commit `a66225f`)
- `conversations/261209-tailscale-network-remote/091310-gemini-built-tailscale-worker.md` (Phase 1, commit `20a1fd6`)

## Work done this session (Stage A — Phase 2 Complete)

- [x] Implemented `src/worker/tailscale-fetch.ts` replacing `src/worker/wisp-fetch.ts`:
  - Direct-first `globalThis.fetch` keeping loopback (`127.0.0.0/8`, `localhost`, `::1`) and CORS-friendly public APIs (`api.deepseek.com`) native.
  - Tailnet destinations (`*.ts.net`, `100.64.0.0/10`, `fd7a:115c:a1e0::/48`, and MagicDNS peer names from `netMap`) always route through the shared Tailscale Worker (`client.fetch(0, ...)`).
  - Public CORS-blocked / `opaqueredirect` fetches replay through Tailscale Exit Node **only** when the user explicitly opts in (`routeBrowserFetchThroughExitNode === true`).
- [x] Implemented zero-patch `unkernel` Tailscale VM networking:
  - `src/worker/vm/tailscale-net.ts`: `createTailscaleNetBackend` implementing `unkernel`'s `NetBackend` (`connect` with `pause`/`resume` flow control, `udp`, `lookup` with `ENOTFOUND` mapping, `close`).
  - `src/worker/vm/unkernel-worker.ts`: custom module Worker (`dist/dsh-browser/unkernel-worker.js`) using `extendDevices(webDevices, { backends: { 'tailscale-port': ... } })` wrapped in `fetchRoutes` (`registry.npmjs.org`, `pypi.org`) and accepting a transferred Tailscale `MessagePort` via `dsh-tailscale-port` — **zero patches to `vendor/unkernel`**.
  - Updated `src/worker/vm/boot.ts` to boot via `createKernelOn(dshPlatform, ...)` spawning `./unkernel-worker.js`.
- [x] Wired lazy Dedicated Tailscale Worker lifecycle into `src/page/bootstrap.ts`, `src/page/control.ts`, `src/worker/main.ts`, and `src/shared/protocol.ts`, plus added a working Tailscale Network panel (Sign In / Auth Key / Control URL / Exit Node selector / opt-in Exit Node browser-fetch toggle / Logout) in `plugins/browser-workspace/src/client.tsx`.
- [x] Removed Wisp completely:
  - Deleted `src/worker/wisp-fetch.ts`, `src/edge/wisp-server.mjs`, `src/edge/wisp-server.d.mts`, `container/wisp/`, `tests/unit/wisp-fetch.test.ts`, `tests/cloudflare/wisp-container.test.ts`.
  - Cleaned `src/edge/worker.js`, `src/edge/worker.d.ts`, `wrangler.toml` (kept `v1` and added `v2` `deleted_classes = ["WispContainer"]`), `scripts/serve.mjs`, `scripts/pack-dist.ts`, `tsdown.config.ts`, `vitest.config.ts`, `vitest.cloudflare.config.ts`, `tests/cloudflare/worker.test.ts`, and `package.json` (removed `@mercuryworkshop/wisp-js` & `@mercuryworkshop/epoxy-tls`, added `prebuilds:tailscale`).
- [x] Added unit tests `tests/unit/tailscale-fetch.test.ts` and `tests/unit/tailscale-net.test.ts`.
- [x] Verified full Stage A suite: `npm run typecheck`, `npm run build`, `npm run test:unit` (13/13 files, 49/49 tests pass), and `npm run test:cloudflare` (1/1 file, 2/2 tests pass).

## Current state

| File | Change |
| --- | --- |
| `src/worker/tailscale-fetch.ts` | Direct-first + tailnet + opt-in Exit Node `fetch()` |
| `src/worker/vm/tailscale-net.ts`, `unkernel-worker.ts`, `boot.ts` | Zero-patch `unkernel` `tailscale-port` `NetBackend` over shared Tailscale Worker `MessagePort` |
| `src/worker/main.ts`, `src/page/control.ts`, `src/page/bootstrap.ts`, `src/shared/protocol.ts` | Lazy Tailscale Worker attachment (`fetchPort` + `vmPort`), removed Wisp control ops & URL helpers |
| `plugins/browser-workspace/src/client.tsx` | Replaced Wisp proxy row with Tailscale Sign-In / Exit Node / opt-in browser fetch UI |
| `src/edge/worker.js`, `worker.d.ts`, `wrangler.toml`, `scripts/serve.mjs`, `scripts/pack-dist.ts`, `tsdown.config.ts`, `package.json`, `vitest*.config.ts`, `tests/cloudflare/worker.test.ts` | Removed Wisp/Epoxy completely; added `v2` `deleted_classes = ["WispContainer"]` DO migration |
| `src/shared/ambient.d.ts` | Ambient types for `#unkernel/*` TS-7 source imports under TS-6 |
| `tests/unit/tailscale-fetch.test.ts`, `tailscale-net.test.ts` | Unit tests for host routing, opt-in exit node, TCP pause/resume, UDP, `ENOTFOUND` |

## Open tasks for the next agent (Stage B — Remote Server Backends)

1. **Phase 3 — Remote `dsh web` Backend over Tailscale SSH (`dsh-go` model, skipping both local `dsh-host` Worker and `unkernel` Linux VM)**:
   - Create `src/remote/types.ts` (`ActiveHostRef`, `RemoteLinkStatus`, `RemoteBootstrapResult`).
   - Create `src/remote/bootstrap.ts`: TypeScript port of `vendor/dsh-go/app/lib/remote/ssh/remote_bootstrap.dart` (`~/.dsh-app-remote/` `web.pid`/`web.st`/`web.cmd`/`web.log`, `DSHAPP_DONE_<nonce>` EXIT trap, PATH probe, refusal to kill mismatched managed instance, explicit `restartManaged()`).
   - Create `src/remote/ssh-link.ts`: lifecycle state machine (`idle`→`tailscaleStarting`→`connecting`→`verifyHostKey`→`startDsh`→`tunnel`→`login`→`connected`/`reconnecting`/`failed`), 15s `sshPing` watchdog (2 misses → reconnect), exponential backoff 1s→30s, `online`/`visibilitychange` kick, seamless `httpSessionId` rebind.
   - Create `src/page/remote-transport.ts` & `src/page/host-chrome.ts`:
     - `ClientTransportHooks` (`fetch`, `createWebSocket` parsing `pathname + search` onto `TailscaleWorkerClient.createWebSocket`, `loadBundle` via Blob `<script>`, `resolveAsset` + `src/sw/sw.ts` `/__remote_asset__/*` pre-cacheFirst hook, `ownsHost: true`).
     - Remote `GET /` HTML replay via `DOMParser` (leaving remote `window.__DSH_BOOT__` untouched; registering static `dist/dsh-browser/browser-workspace.js` via wrapped `modules.entries.start` → `loader.create` so `client-hmr` `entries.sync` never unmounts it).
     - Outside-Cordis `host-chrome.ts` status/recovery/auth banner with **Switch to Local** escape hatch (plus `?host=local` override).
   - Update `src/page/bootstrap.ts` & `src/page/boot-progress.ts` to branch on `localStorage` `dsh-browser:active-host`: in Remote Mode spawn ONLY the Tailscale Worker and skip `dsh-host` Worker / VFS / `unkernel` VM completely.
   - Unit tests (`tests/unit/remote-bootstrap.test.ts`, `ssh-link.test.ts`, `remote-transport.test.ts`), verify, write Phase 3 handoff, commit atomically.
2. **Phase 4 — Remote Hosts Settings UI (`plugins/browser-workspace/src/client.tsx`) & E2E Verification**:
   - Add Remote Hosts management group (Host Switcher, Tailnet peer quick-add with `Tailscale SSH` badge, Managed vs Attach-only modal, TOFU fingerprint dialog, Restart Managed DSH confirmation, Tailscale SSH audit fingerprint display, conditional `ctx.inject` hiding local-only controls in Remote Mode).
   - Emit static `dist/dsh-browser/browser-workspace.js` copy in `scripts/pack-dist.ts`.
   - End-to-end verification, write final handoff, commit atomically.

## Key decisions

| Decision | Rationale |
| --- | --- |
| Zero-patch `unkernel-worker.ts` via `extendDevices` + `createKernelOn` | Avoids maintaining a ~150-line `patches/unkernel.patch` and avoids rebuilding `unkernel`'s npm dist while sharing the single Tailscale Worker over `MessagePort` |
| Ambient types for `#unkernel/*` in `src/shared/ambient.d.ts` | `vendor/unkernel` targets TypeScript 7 (`va.ts` triggers TS7022 on TS 6.0.3); bundling via `tsdown` works cleanly while `tsc` checks against `unkernel/web`'s `.d.mts` |
| Explicit `v2` `deleted_classes = ["WispContainer"]` migration in `wrangler.toml` | Required by Cloudflare Workers when removing a deployed Durable Object class |

## Blockers

- None. Pre-existing unstaged edits in `package.json` (`unkernel` version), `scripts/pack-dist.ts` (directory-picker lines), and `src/worker/main.ts` (`DSH_DIRECTORY_PICKER_DEFAULT_PATH`) were preserved unstaged via selective hunk staging.

## Suggested next step

Implement Stage B Phase 3 (`src/remote/{types,bootstrap,ssh-link}.ts`, `src/page/{remote-transport,host-chrome}.ts`, `src/sw/sw.ts` `/__remote_asset__/` hook, and Remote Mode branching in `src/page/bootstrap.ts`), add Vitest unit tests, verify, write Phase 3 handoff note, and commit atomically.
