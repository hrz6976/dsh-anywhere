# Handoff Note — 290111 · gemini · claude-account-signin-and-cors-relay

> Companion to `290110-gemini-claude-session-overview-and-architecture.md`. Covers everything Claude and its subagent (`agent-a9065954cada455b3`) built to make DeepSeek Account OAuth sign-in and remote git smart-HTTP work from a 100% static browser PWA.

---

## Root Causes Diagnosed

Before Claude's session, clicking **登录 (Sign in)** with a DeepSeek Account failed for four independent reasons:

1. **`Buffer` lacked `base64url`**: Upstream `@deepseek-ai/dsh-deepseek-account` encodes PKCE verifier, challenge, and `state` via `base64url`. The Worker runtime bundles feross `buffer@6`, which throws on `'base64url'`, immediately aborting sign-in with `errorCode: protocol`.
2. **`node:crypto` lacked `timingSafeEqual`**: Used by the OAuth callback handler to validate the returned `state` parameter.
3. **Missing CORS headers on account endpoints**: While inference (`https://api.deepseek.com`) already sends CORS headers (so **API-key usage never needs a relay**), `https://platform.deepseek.com/auth-api/**` and `https://harness.deepseek.com/api/**` send no `Access-Control-Allow-Origin` and respond `405` to `OPTIONS` preflights.
4. **Loopback-only OAuth `redirect_uri`**: DeepSeek's OAuth server and the upstream account plugin both reject non-loopback callback origins (`https://hrz6976.github.io`), accepting only `http://127.0.0.1:<port>`, `http://localhost:<port>`, or `http://[::1]:<port>`. Furthermore, the upstream Worker tunnel pins the synthetic HTTP `Host` header to its own internal origin, so a plain tunnel fetch to `/oauth/callback` returns `404`.

---

## Architecture & Data Flow

### 1. Build-Time Relay Configuration (`src/shared/protocol.ts`, `scripts/build.ts`)
Per user instruction ("just go ahead and use our cloudflare proxy. No need for this setting in the UI"), Claude removed the earlier Settings relay input and fixed the relay URL at build time:
- `scripts/build.ts`: Injects `define: { __DSH_RELAY__: JSON.stringify(RELAY.replace(/\/+$/, '')) }` where `RELAY = process.env.DSH_RELAY ?? 'https://dsh-cors-relay.1919114.xyz'` (empty string disables relaying for both account sign-in and git).
- `src/shared/protocol.ts`: Exports `RELAY`, `RELAYED_ACCOUNT_ORIGINS` (`platform.deepseek.com` → `platform`, `harness.deepseek.com` → `harness`), `DEFAULT_LOOPBACK_CALLBACK_ORIGIN = 'http://127.0.0.1:41917'`, `OAUTH_CALLBACK_CHANNEL = 'dsh-browser-oauth-callback'`, and `isLoopbackHttpOrigin()`.

### 2. Self-Hosted Cloudflare Worker CORS Relay (`relay/`)
Built and deployed by Claude's background subagent (`agent-a9065954cada455b3`, Claude Opus) to avoid exposing `x-dsh-auth-token` / OAuth codes to third-party public CORS proxies:
- **Files**:
  - `relay/src/index.js` (222 lines, zero dependencies)
  - `relay/wrangler.toml` (`name = "dsh-cors-relay"`, `compatibility_date = "2026-11-01"`, `workers_dev = true`, custom domain route `dsh-cors-relay.1919114.xyz`)
  - `relay/package.json` (`dev` and `deploy` pinned to `wrangler@4.40.0`)
  - `relay/README.md`
- **Live Deployment**:
  - Custom domain: `https://dsh-cors-relay.1919114.xyz`
  - Fallback workers.dev: `https://dsh-cors-relay.12f23eddde.workers.dev`
  - Deployed Cloudflare Worker Version ID: `78d24949-f9ca-482d-b4d6-5fd1923d8f89`
- **Routes**:
  - `GET /` → Plain-text health & usage info (no `Origin` required).
  - `GET|POST /platform/<path>?<query>` → `https://platform.deepseek.com/<path>?<query>` (`redirect: 'manual'`).
  - `GET|POST /harness/<path>?<query>` → `https://harness.deepseek.com/<path>?<query>` (`redirect: 'manual'`).
  - `GET /git/<host>/<repo>/info/refs?service=git-upload-pack|git-receive-pack` (`redirect: 'follow'`) and `POST /git/<host>/<repo>/git-upload-pack|git-receive-pack` (`redirect: 'manual'`) → `https://<host>/<repo>/...` (matching `isomorphic-git`'s `corsProxy` contract).
- **Security Controls**:
  - **Origin Allowlist**: Only `https://hrz6976.github.io` and loopback regex `/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/`. Missing or unknown origins receive `403`.
  - **Git Host & Path Allowlist**: Only `github.com`, `gitlab.com`, `codeberg.org`, `bitbucket.org`, `gitee.com`, `git.sr.ht`; rejects `/../` and `/./`; rejects non-smart-HTTP paths (`403`).
  - **Header Hygiene**: Strips `host`, `origin`, `referer`, `cookie`, `cf-*`, `x-forwarded-*`, `sec-fetch-*`, `x-real-ip`, `true-client-ip` on DeepSeek requests; strips `set-cookie` / `set-cookie2` / CSP / HSTS on responses; restricts git forwarded headers to an explicit 6-header allowlist (`authorization`, `content-type`, `accept`, `git-protocol`, `user-agent`, `accept-encoding`, defaulting UA to `git/isomorphic-git`); never logs or stores credentials.

### 3. Worker Account Bridge (`src/worker/account-bridge.ts`)
1. **`installAccountRelayFetch()`**: Wraps `globalThis.fetch` in the host Worker. Any request targeting `https://platform.deepseek.com` or `https://harness.deepseek.com` is transparently rewritten to `${RELAY}/platform/...` or `${RELAY}/harness/...`. Requests to `https://api.deepseek.com` are untouched.
2. **`rewriteTunnelFrame(data)`**: Intercepts page → Worker tunnel frames in `src/worker/main.ts` before forwarding to `host.handleMessage`. For `POST */api/account/startSignIn`:
   - Parses Typert's named-argument JSON payload (`payload.args.callbackOrigin`). *(Bug caught and fixed live: initially assumed positional array, fixed to handle `{ args: { client, callbackOrigin, loginSource } }`.)*
   - When the page is not served on loopback HTTP (`config.loopbackCallbackOrigin !== null`), swaps `args.callbackOrigin` to `http://127.0.0.1:41917`.
   - Emits `{ event: 'account-sign-in-started', callbackOrigin, rewritten }` over the `dsh-browser-ctrl` `MessagePort`.
3. **`deliverOAuthCallback(href, listener)`**: Validates loopback `/oauth/callback`, constructs a synthetic HTTP GET exchange via `createSyntheticExchange` with `headers: { host: url.host }` (matching the exact loopback `Host` the account plugin expects), and invokes the upstream web server `RequestListener` at `runAtAsyncContextRoot(...)`. Returns the HTTP status code (`302`/`204` success, `200` code exchange failure, `400` state mismatch, `410` expired, `404` no pending sign-in).

### 4. Page Account Bridge & Two Callback Modes (`src/page/account-bridge.ts`, `scripts/serve.mjs`, `plugins/browser-workspace/src/client.tsx`)
- **`resolveHostConfig()`**: If `location.origin` is loopback HTTP (`isLoopbackHttpOrigin`), sets `loopbackCallbackOrigin: null` (keep page origin); otherwise sets `DEFAULT_LOOPBACK_CALLBACK_ORIGIN` (`http://127.0.0.1:41917`).
- **Mode A — Local Development (`http://127.0.0.1:<port>/dsh/`)**:
  - `scripts/serve.mjs` serves an HTML page at `/oauth/callback` that opens `BroadcastChannel('dsh-browser-oauth-callback')`, posts `{ href: location.href }`, waits for `{ ack, ok, error }`, and auto-closes the tab on success.
  - `listenForBroadcastCallbacks(ctrl)` in `src/page/account-bridge.ts` receives the broadcast, calls `deliverCallback(ctrl, href)` → Worker `oauthCallback` control op, and posts back the acknowledgement.
- **Mode B — Static Hosting / GitHub Pages / iPhone Home Screen PWA**:
  - Because `rewritten: true`, the native UI plugin's `FinishSignInModal` (registered in upstream's `shell.overlay` slot) automatically opens when `account-sign-in-started` fires.
  - After approving on `platform.deepseek.com`, the browser redirects to the unreachable `http://127.0.0.1:41917/oauth/callback?code=...&state=...` page. The user copies that URL, pastes it into the modal ("完成 DeepSeek 登录"), and clicks **完成登录**.
  - `parseCallbackUrl()` validates loopback origin, `/oauth/callback` path, and `code` + `state` query params before invoking `deliverCallback()`.

---

## Verification Results

- **Relay live curl checks** (by subagent): Verified `GET /` (`200`), `OPTIONS /platform/auth-api/v0/dsh/auth_init` (`204` with proper `ACAO`/`ACAH`/`ACAM`), `POST` forwarding (`422` JSON from DeepSeek), git `info/refs` smart-HTTP, and `403` rejections for disallowed origins, non-allowlisted git hosts, and non-smart-HTTP git paths.
- **Playwright E2E scenarios** (`tests/e2e.mjs`, Chrome):
  - `signIn`: Clicks 登录 on loopback, verifies real `https://platform.deepseek.com/...` authorize popup opens, visits `/oauth/callback?code=fake&state=forged`, verifies callback reaches upstream account plugin via BroadcastChannel and is rejected with `state mismatch` (`400`, proving `timingSafeEqual` and callback replay work end-to-end).
  - `signInPaste`: Serves app over LAN IP (simulating GitHub Pages non-loopback origin), clicks 登录, verifies `FinishSignInModal` opens automatically, pastes forged `http://127.0.0.1:41917/oauth/callback?code=fake&state=forged`, verifies `state mismatch` response in the modal.
- **Live GitHub Pages check**: Confirmed `https://hrz6976.github.io/dsh/` triggers real DeepSeek authorize popup and paste modal.

---

## Maintenance Notes & Caveats

- **Adding origins or git hosts**: Edit `ALLOWED_ORIGINS` or `GIT_HOSTS` in `relay/src/index.js` and run `cd relay && npm run deploy`.
- **Self-hosting fork**: Anyone hosting `dsh-browser` on a different origin must either deploy their own relay (`DSH_RELAY=https://... npm run build`) or add their origin to `ALLOWED_ORIGINS`.
- **No silent token expiry handling needed**: Refresh/profile calls to `harness.deepseek.com` and `platform.deepseek.com` automatically pass through `installAccountRelayFetch()` as long as `RELAY` is configured.
