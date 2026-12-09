# Handoff Note — 091418 · gemini · complete-tailscale-remote

## Inherited context

Completing `conversations/261209-tailscale-network-remote/`. Prior phase commits and handoff notes:
- Phase 0 (`a66225f`): `conversations/261209-tailscale-network-remote/091304-gemini-built-ts-wasm.md` — custom Go 1.27.4 WASM Tailscale + SSH runtime (`go/ts-wasm/`, `scripts/build-ts-wasm.ts`, `prebuilds/ts-wasm.wasm` + `prebuilds/wasm_exec.js`).
- Phase 1 (`20a1fd6`): `conversations/261209-tailscale-network-remote/091310-gemini-built-tailscale-worker.md` — Dedicated Tailscale Worker with `navigator.locks` single-owner tab lock, IndexedDB `dsh-browser-tailscale-v1` state store, and `TailscaleWorkerClient`.
- Phase 2 (`da8e5d7`): `conversations/261209-tailscale-network-remote/091405-gemini-ported-netstack-tailscale.md` — `tailscale-fetch.ts`, zero-patch `unkernel` `tailscale-port` `NetBackend`, full Wisp/Epoxy removal (including `wrangler.toml` `v2` `deleted_classes = ["WispContainer"]`).
- Phase 3 (`2e1cea7`): `conversations/261209-tailscale-network-remote/091414-gemini-built-remote-ssh-backend.md` — `dsh-go`-compatible `~/.dsh-app-remote/` SSH bootstrap, `SshHostLink`, `RemoteTailscaleTransport`, outside-Cordis `host-chrome.ts`, Remote Mode boot path skipping local `dsh-host` Worker & `unkernel` VM, and SW `/__remote_asset__/*` proxy.

## Work done this session (Stage B — Phase 4 Complete)

- [x] Updated `plugins/browser-workspace/src/client.tsx`:
  - Added **Settings → General → Remote Hosts** (`order: 42`): active backend summary with SSH host-key SHA-256 fingerprint audit display, 1-click **Switch to Local**, **Restart managed DSH**, saved remote host CRUD + **Connect** switcher, Tailnet peer quick-add list (highlighting `Tailscale SSH` peers), and Add/Edit Remote Host modal supporting Managed vs Attach-only modes, Tailscale SSH / OpenSSH Private Key / Password auth, and explicit opt-in checkbox for persisting credentials to IndexedDB (default: Worker RAM only).
  - Made plugin Remote-Mode safe: top-level `export const inject = ['slots']`, gating local-only services (`contextMenus`, `sessions`, `workspaces`) via `ctx.inject(...)` only in Local Mode, and hiding local-storage controls (`ImportRow`, `ExportRow`, `BrowserDataRow`, directory context menu, `UnsupportedBrowserModal` JSPI prompt) in Remote Mode.
- [x] Added Playwright E2E test `tests/tailscale-remote.spec.ts` verifying in live Chromium:
  - Saving & listing a remote host via the Dedicated Tailscale Worker + IndexedDB.
  - Remote Mode completely skips spawning `dsh-browser/worker.js` and skips downloading `vfs-image.*.tar.gz`.
  - Unreachable/missing remote host displays the outside-Cordis `#dsh-remote-host-banner` recovery UI, and `?host=local` recovers cleanly to Local Mode.
- [x] Verified full stack end-to-end:
  - `(cd go/ts-wasm && go test -race ./...)` — PASS (5/5 Go tests)
  - `npm run typecheck` — PASS
  - `npm run build` — PASS
  - `npm run test:unit` — PASS (16/16 files, 58/58 tests)
  - `npm run test:cloudflare` — PASS (1/1 file, 2/2 tests on `workerd`)
  - `npx playwright test tests/tailscale-remote.spec.ts --project=chrome` — PASS (1/1)
  - Zero patches to `vendor/tailscale` and zero patches to `vendor/unkernel`.

## Current state

| File | Change |
| --- | --- |
| `plugins/browser-workspace/src/client.tsx` | Added Remote Hosts Settings UI, Tailnet peer quick-add, host modal, and Remote-Mode-safe conditional `ctx.inject` |
| `tests/tailscale-remote.spec.ts` | Playwright Chromium E2E test for Tailscale Worker host persistence, Remote Mode skipping local VM/VFS, recovery banner, and `?host=local` |

## Open tasks for the next agent

1. **Optional live Tailnet E2E / deployment follow-ups**:
   - Run `npm run deploy` (which uploads `ts-wasm.<hash>.wasm` + `wasm_exec.<hash>.js` to R2 and applies the `v2` `deleted_classes = ["WispContainer"]` Cloudflare Workers migration) when ready to ship.
   - Optionally install `wasm-opt` (Binaryen) on the build machine and re-run `npm run prebuilds:tailscale` to shrink `prebuilds/ts-wasm.wasm` further before production upload.
   - Optionally add a Go `chromedp` / Playwright live `testcontrol` + `derper` + `tsnet` peer E2E test exercising a full mock remote `dsh web` login in CI.
   - Note: `tests/vm-net.spec.ts` (if present from pre-Tailscale Wisp tests) should be audited against the new Tailscale VM networking if running the full legacy Playwright suite.

## Key decisions

| Decision | Rationale |
| --- | --- |
| Top-level `inject = ['slots']` + conditional `ctx.inject` for local-only services | Ensures `@dsh-browser/browser-workspace` mounts cleanly inside any remote `dsh web` profile even if remote profiles omit `contextMenus` or `workspaces` |
| Keep credentials in Tailscale Worker RAM unless user explicitly checks "Remember credentials" | Avoids silently writing plaintext OpenSSH passwords/private keys to IndexedDB; steers users toward zero-secret Tailscale SSH |

## Blockers

- None. Pre-existing unrelated unstaged edits in the workspace remain untouched and uncommitted.

## Suggested next step

Test against a real Tailscale peer running `dsh web` (via `npm run build && npm run serve`), or install `wasm-opt` and run `npm run prebuilds:tailscale && npm run build && npm run deploy` to roll out to production.
