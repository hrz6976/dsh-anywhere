# Handoff Note — 091820 · gemini · verified-e2e-act-ci

## Inherited context

Following Claude's Phase 1 (`583a6fb`, configurable network backend preference) and Phase 2 (`1e6a591`, optional Linux sandbox), performed full end-to-end browser verification (Chrome + WebKit), mocked GitHub Actions locally via `act` in an Ubuntu 24.04 Docker container, fixed the bugs uncovered, and prepared `main` for push.

## Bugs found and fixed

1. **Custom Wisp proxy tab broken in Settings → Network** (`plugins/browser-workspace/src/client.tsx`):
   - `583a6fb` replaced `WispProxyRow`'s local `mode` state with `const mode = wispMode(saved)`, so clicking **Custom (`自定义`)** while on the default relay left `saved === null` and never rendered the custom URL input.
   - Restored local `mode` state synchronized with `saved` via `useEffect`, so clicking **Custom** opens the URL input immediately while still reflecting saved preference changes.
2. **Stale `/root/.dsh/network.json` assertions in `wispAutoFallback`** (`tests/e2e.spec.ts`):
   - Updated `wispAutoFallback` to check `/root/.dsh/dsh-browser.json` (`wispUrl` set on save, `null` on reset).
3. **CI / artifact / Go toolchain wiring** (`.github/workflows/ci.yml`, `scripts/link-dist-assets.mjs`):
   - Excluded `dist/ts-wasm.*.wasm.gz` and `dist/ssh.*.wasm.gz` from the `dist` CI artifact upload and added `ensureLink` calls in `scripts/link-dist-assets.mjs` so downstream `test`/`e2e`/`deploy` jobs re-link them from `prebuilds/`.
   - Added `actions/setup-go@v5` (`go-version-file: go/remote-core/go.mod`) to `test` (running `go test -race ./...` in `go/remote-core` and `go/ssh`) and to Chrome `e2e` (for `tests/tailscale-remote.spec.ts`'s `mock-remote-host`).
4. **Lockfile & prebuild sync for `unkernel 0.3.0-261208-e33fa0c`**:
   - Committed the matching `package-lock.json`, `vendor/unkernel`, `scripts/build-alpine-erofs.ts`, and `prebuilds/*` so `npm ci`, `npm run prebuilds:check`, and `unkernel-worker.ts` (`webCpuBlock`) match `package.json` cleanly in GitHub Actions.
5. **Added Chrome E2E coverage for Settings → Network & Sandbox** (`tests/tailscale-remote.spec.ts`):
   - Verifies EasyTier is disabled, switching Network backend (`Wisp` ↔ `Tailscale`) updates preferences, toggling **Sandbox** off persists across reload and rejects `vmExec` with the actionable `Linux sandbox is off` message, and toggling back on restores it.

## Verification

- **Local Go `-race` tests**: `go/remote-core` (7/7), `go/ssh` (2/2), `go/ts-wasm` — **PASS**
- **Local `prebuilds:check`, `typecheck`, `build`**: **PASS**
- **Local Vitest**: `test:unit` (20/20 files, 77/77 tests), `test:cloudflare` (2/2 files, 6/6 tests) — **PASS**
- **Playwright Chrome**:
  - `tests/tailscale-remote.spec.ts`: 3/3 (8.5s — host store, live SSH-over-Wisp Remote Mode, Network/Sandbox Settings) — **PASS**
  - `tests/e2e.spec.ts -g wispAutoFallback`: 1/1 (25.0s) — **PASS**
  - `tests/e2e.spec.ts`, `opfs-vfs.spec.ts`, `vm-boot.spec.ts`, `vm-runtime.spec.ts`: all non-`@network` tests passed (32/32; `@network` tests hitting `example.com`/`platform.deepseek.com` fail only on this host's macOS TUN `198.18.x.x` fake-IP DNS rejected by Wisp SSRF filter).
- **Playwright WebKit**: `boot`, `settings`, `defaultWorkspace`, `persistence` — 4/4 **PASS**
- **GitHub Actions via `act` (`ubuntu-24.04` Linux arm64 Docker)**:
  - `CI/build`: `checkout`, `setup-node@v7`, `pnpm`, `patch:upstream`, `build:artifacts`, `npm ci`, `prebuilds:check`, `typecheck`, `build` (`DSH_DISTROS_BASE=https://cdn.dsh.1919114.xyz`), `upload-artifact` — **PASS**
  - `CI/test`: `checkout`, `setup-node@v7`, `setup-go@v5` (Go 1.27.4), `npm ci`, `download-artifact`, `link-dist-assets.mjs`, `go test -race` (`remote-core` + `ssh`), `test:unit` (20/20, 77/77), `test:cloudflare` (2/2, 6/6) — **PASS**
