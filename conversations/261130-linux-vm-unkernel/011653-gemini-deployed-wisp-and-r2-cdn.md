# Handoff Note — 011653 · gemini · deployed-wisp-and-r2-cdn

## Inherited context

- Thread: `conversations/261130-linux-vm-unkernel/`
- Prior note: `conversations/261130-linux-vm-unkernel/011614-gemini-verified-erofs-and-wasm-suites.md`

## Work done this session

- [x] **Connected R2 Custom Domain `cdn.dsh.1919114.xyz` + CORS + 1-year `immutable` headers**:
  - Bound `cdn.dsh.1919114.xyz` (TLS 1.2+) directly to R2 bucket `dsh-browser-distros`, configured cross-origin `Range` / `Content-Range` / `ETag` CORS rules, and uploaded all 12 distro/WASM objects with `Cache-Control: public, max-age=31536000, immutable`.
  - Built and deployed `dsh-browser` with `DSH_DISTROS_BASE=https://cdn.dsh.1919114.xyz/distros` (and wired the same env + `--cache-control` in `.github/workflows/ci.yml`), bypassing the Worker completely on `/distros/*` (**0 Worker invocations**).
- [x] **Built, pushed, fixed, and verified live Cloudflare `WispContainer` (`wss://dsh.1919114.xyz/_relay/wisp/`)**:
  - Added `image_build_context = "."` in `wrangler.toml` and `.dockerignore` (shrinking Docker build context from > 4 GB to `357 KB`).
  - Fixed `WispContainer.fetch()` in `src/edge/worker.js` to rewrite `request.url` to `http://container/...` before `port.fetch(...)` (Cloudflare Containers rejects `https://` on internal TCP port forwarding).
  - Deployed `dsh-browser-wispcontainer` (`a03e6227-7f28-43fd-b636-3cf106c29c9d`) and verified a live production Wisp v1 binary `CONTINUE` handshake (`[3, 0, 0, 0, 0, 128, 0, 0, 0]`) over `wss://dsh.1919114.xyz/_relay/wisp/` in `2.34 s` cold start.

## Current state

| File | Change |
| --- | --- |
| `.dockerignore` & `wrangler.toml` | Set `image_build_context = "."` and narrowed Docker context to `357 KB` |
| `src/edge/worker.js` | Rewrote `WispContainer` internal `port.fetch()` URL to `http://container/...` with 10 s cold-start retry window |
| `.github/workflows/ci.yml` | Set `DSH_DISTROS_BASE: https://cdn.dsh.1919114.xyz/distros` and `--cache-control "public, max-age=31536000, immutable"` |

## Open tasks for the next agent

- One-time 10-second Cloudflare Dashboard step to make non-standard extensions (`.erofs`, `.wasm`, `.data`) return `cf-cache-status: HIT` alongside `.js`/`.ttf` (which already return `HIT`): in Cloudflare Dashboard for `1919114.xyz` → **Caching → Cache Rules → Create rule**, match `Hostname equals cdn.dsh.1919114.xyz` → **Cache eligibility: Eligible for cache** (Wrangler's OAuth token lacks the zone `Cache Rules` API scope).

## Key decisions

| Decision | Rationale |
| --- | --- |
| Serve R2 via `cdn.dsh.1919114.xyz` while keeping `/_relay/wisp/` same-origin on `dsh.1919114.xyz` | Bypassing the Worker on R2 eliminates 100% of Worker request billing on large `.erofs`/`.wasm` reads; keeping Wisp on `dsh.1919114.xyz/_relay/wisp/` avoids extra DNS/TLS handshakes and preserves same-origin WebSocket auth. |
