# Handoff Note — 031747 · gemini · complete-cloudfront-mirror

## Inherited context

No prior handoff thread existed for China-friendly deployment. Started new thread `conversations/261203-cloudfront-china-mirror/`.

The production site (`https://dsh.1919114.xyz` + R2 custom domain `https://cdn.dsh.1919114.xyz`, zone `1919114.xyz`, unregistered / no ICP filing) was slow for Mainland China users because:
1. Cloudflare Free Anycast routes China traffic through LAX (Los Angeles).
2. Cloudflare Free does not cache `.erofs`, `.tar.gz`, or `.wasm` by default (`cf-cache-status: DYNAMIC`), causing every R2 fetch to traverse `China → LAX → APAC R2 → LAX → China` with zero edge caching.
3. The Wisp WebSocket proxy (`/_relay/wisp/`) ran inside a Cloudflare Container (`WispContainer`) that sleeps after 10 minutes, adding container cold-start latency on top of LAX routing.

## Work done this session

- [x] Audited Cloudflare zone `1919114.xyz`, Worker `dsh-browser`, R2 bucket `dsh-browser-distros` (`APAC`), and AWS account `358020265277` (CloudFront + Lightsail `ap-southeast-1`).
- [x] Provisioned a single-domain, ICP-free CloudFront mirror at **`https://dsh-anywhere.1919114.xyz`** (`E3AF390G9D4KSS` / `d3qpxm0y07op8k.cloudfront.net`, `PriceClass_All`, HTTP/2 + HTTP/3, ACM cert `arn:aws:acm:us-east-1:358020265277:certificate/e28a69ec-9eae-46a5-8d23-b6a000acd26e`):
  - `/*` (default) → `dsh.1919114.xyz` (Cloudflare Worker static PWA, `Managed-CachingOptimized`, `Compress: true` for Brotli/Gzip on HTML/JS/CSS and the 10 MB `vm/unkernel.*.wasm`).
  - `/_pkg/*` → `cdn.dsh.1919114.xyz` (R2 `dsh-browser-distros`, `Compress: false` so `.tar.gz` never gets double-compressed, custom cache policy `dsh-r2-immutable-cors` / `6d168ef8-b507-4a60-b29b-814129e4ff51`, 5-line CloudFront Function `dsh-strip-pkg-prefix` stripping `/_pkg` on `viewer-request`).
  - `/_relay/*` → `sg-1.1919114.xyz:9443` (`http-only`, `Managed-CachingDisabled`, `Managed-AllViewerExceptHostHeader`, injecting `X-Origin-Verify` custom header).
- [x] Deployed a standalone native Node v22.14.0 Wisp v1 server on AWS Lightsail `sg-2` (`sg-1.1919114.xyz`, `54.179.246.79`, `ap-southeast-1`) in `/opt/dsh-wisp`, managed by `systemd` (`dsh-wisp.service`, `User=ubuntu`, `MemoryMax=128M`, `Restart=always`, TCP port `9443` opened on Lightsail firewall; ports `443`, `8443`, `62020` left untouched). Requests without a valid `X-Origin-Verify` header silently close the socket (`socket.destroy()`).
- [x] Updated repo code to support `https://dsh-anywhere.1919114.xyz` while keeping `https://dsh.1919114.xyz` and `https://cdn.dsh.1919114.xyz` untouched on Cloudflare.
- [x] Built (`DSH_DISTROS_BASE=https://cdn.dsh.1919114.xyz npm run build`) and deployed Cloudflare Worker (`npx wrangler deploy --containers-rollout=none`, Version `7810889d-cb71-4bb1-97f4-05721d8a02c1`).
- [x] Cleaned up all temporary/unused resources (`origin.dsh.1919114.xyz`, `r2-origin.dsh.1919114.xyz`, `wisp-origin.dsh-anywhere.1919114.xyz`, `cdn.dsh-anywhere.1919114.xyz`, CloudFront `E241MPQHNKN9WL`, and 2 unused ACM certs).
- [x] Verified end-to-end:
  - `https://dsh-anywhere.1919114.xyz/` → `HTTP/2 200` (`SIN2-P4`), `vm/unkernel.*.wasm` compressed (`gzip`)
  - `https://dsh-anywhere.1919114.xyz/_pkg/alpine-core.1a84d6c29a41e218.erofs` → `HTTP/2 206` Range, `x-cache: Hit from cloudfront` (`SIN2-P4`), no `Content-Encoding`
  - `http://sg-1.1919114.xyz:9443/_relay/` (no secret) → `curl (52) Empty reply from server`
  - `https://dsh-anywhere.1919114.xyz/_relay/` → `HTTP/2 200` (`dsh-browser relay (sg-1)`)
  - `wss://dsh-anywhere.1919114.xyz/_relay/wisp/` (`Origin: https://dsh-anywhere.1919114.xyz`) → `HTTP/1.1 101 Switching Protocols` + Wisp v1 `CONTINUE` frame (`8209030000000080000000`)

## Current state

### Repo changes (this commit)

| File | Change |
| ---- | ------ |
| `package.json` | Added `https://dsh-anywhere.1919114.xyz` to `config.allowedOrigins` |
| `src/shared/protocol.ts` | Added `resolveDistrosBase()` so `dsh-anywhere.1919114.xyz` resolves `https://cdn.dsh.1919114.xyz` to same-origin `https://dsh-anywhere.1919114.xyz/_pkg` |
| `src/sw/sw.ts` | Mirrored the same `dsh-anywhere.1919114.xyz` → `/_pkg` rewrite during Service Worker precaching |

### Cloud / Infrastructure state

- **Cloudflare DNS (`1919114.xyz`, zone `59652d544f5782314b1cfa5e33dccb76`)**:
  - `dsh-anywhere.1919114.xyz` → `CNAME d3qpxm0y07op8k.cloudfront.net` (DNS-only)
  - Two `_*.dsh-anywhere.1919114.xyz` ACM validation CNAMEs kept for automatic ACM cert renewal
  - `dsh.1919114.xyz` and `cdn.dsh.1919114.xyz` remain unchanged on Cloudflare
- **R2 CORS (`dsh-browser-distros`)**: `https://dsh-anywhere.1919114.xyz` was added to allowed origins (harmless to keep even though `/_pkg/*` is now same-origin).
- **AWS CloudFront**:
  - Single distribution `E3AF390G9D4KSS` (`d3qpxm0y07op8k.cloudfront.net`)
  - Cache Policy `dsh-r2-immutable-cors` (`6d168ef8-b507-4a60-b29b-814129e4ff51`)
  - CloudFront Function `dsh-strip-pkg-prefix` (`cloudfront-js-2.0`)
- **AWS Lightsail (`sg-2`, `ap-southeast-1`, `54.179.246.79`)**:
  - Service: `dsh-wisp.service` (`/etc/systemd/system/dsh-wisp.service`), files in `/opt/dsh-wisp/` (`server.mjs`, `package.json`, `.env`, `node/`).
  - Secret: stored in `/opt/dsh-wisp/.env` (`ORIGIN_VERIFY_SECRET`) and injected by CloudFront `E3AF390G9D4KSS` origin `wisp-sg1` as `X-Origin-Verify`.

## Open tasks for the next agent

1. **Future deployments**: After running `npm run deploy` (which updates Cloudflare Workers), if unhashed assets (`/dsh-browser/worker.js`, `/dsh-browser/bootstrap.js`, `/dsh-browser/office-worker.js`, `/dsh-browser/onnx-worker.js`) change, invalidate them on CloudFront `E3AF390G9D4KSS`:
   ```bash
   aws cloudfront create-invalidation --distribution-id E3AF390G9D4KSS --paths "/index.html" "/sw.js" "/dsh-browser/*"
   ```
2. **Optional**: If long-idle Wisp WebSockets ever disconnect after CloudFront's 60 s idle read timeout, add a ~30 s WebSocket ping interval in `/opt/dsh-wisp/server.mjs` (or client keepalive).
3. **Optional**: If you want `cdn.dsh.1919114.xyz` itself to cache `.erofs`/`.tar.gz`/`.wasm` on Cloudflare Free for overseas users, add a Cloudflare Cache Rule ("Eligible for cache") on `cdn.dsh.1919114.xyz`.

## Key decisions

| Decision | Rationale |
| -------- | --------- |
| Separate mirror domain `dsh-anywhere.1919114.xyz` instead of replacing `dsh.1919114.xyz` | Keeps overseas users on \$0 Cloudflare Workers + R2 and avoids breaking existing setups; CloudFront's 1 TB/mo permanent free tier serves China users via APAC POPs (`HKG`/`NRT`/`SIN`). |
| Collapse R2 onto same-origin `/_pkg/*` via 5-line CloudFront Function `dsh-strip-pkg-prefix` | Eliminates second domain (`cdn.dsh-anywhere`), second CloudFront distribution, extra TLS handshake, and CORS preflights; 2M/mo free CF Function invocations with zero R2 re-upload. |
| Native Node v22 `systemd` service on Lightsail `sg-2:9443` (`http-only` from CloudFront) | `sg-2` has 456 MB RAM (160 MB free), so Docker + Caddy would waste memory. Browser↔CloudFront is WSS and Wisp payloads are already end-to-end TLS (`epoxy-tls`), so `http-only` inside AWS Singapore avoids Certbot/Caddy/extra domains while keeping ports `443`/`8443`/`62020` untouched. |
| Silent `socket.destroy()` on missing/invalid `X-Origin-Verify` | Prevents internet scanners from fingerprinting or abusing port `9443` directly while keeping `server.mjs` minimal. |

## Blockers

- None.

## Suggested next step

Test `https://dsh-anywhere.1919114.xyz` end-to-end in a browser from Mainland China (cold boot, Linux VM boot, and DeepSeek sign-in over Wisp) and add the CloudFront invalidation command to `npm run deploy` if desired.
