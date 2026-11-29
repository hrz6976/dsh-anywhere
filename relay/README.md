# dsh-cors-relay

A small, dependency-free Cloudflare Worker that lets the browser-only DeepSeek Harness PWA
(<https://hrz6976.github.io/dsh/>) reach upstreams that send no CORS headers.

Deployed at `https://dsh-cors-relay.1919114.xyz` (also `https://dsh-cors-relay.<account>.workers.dev`).

## Routes

| Path | Upstream |
| --- | --- |
| `GET /` | health / usage text (no Origin needed) |
| `/platform/<path>?<query>` | `https://platform.deepseek.com/<path>?<query>` |
| `/harness/<path>?<query>` | `https://harness.deepseek.com/<path>?<query>` |
| `GET /git/<host>/<repo>/info/refs?service=git-upload-pack\|git-receive-pack` | `https://<host>/<repo>/info/refs?...` |
| `POST /git/<host>/<repo>/git-upload-pack` / `git-receive-pack` | `https://<host>/<repo>/...` |

- **DeepSeek**: GET/POST. All request headers are forwarded except hop-by-hop and identifying ones
  (`host`, `origin`, `referer`, `cookie`, `cf-*`, `x-forwarded-*`, `x-real-ip`, `sec-fetch-*`).
  Redirects are not followed (`redirect: 'manual'`).
- **Git** uses isomorphic-git's `corsProxy` format: set `corsProxy: 'https://dsh-cors-relay.1919114.xyz/git'`.
  Only smart-HTTP paths are relayed, and only to `GIT_HOSTS` (github.com, gitlab.com, codeberg.org,
  bitbucket.org, gitee.com, git.sr.ht), so it is not an open proxy. Forwarded headers: `authorization`,
  `content-type`, `accept`, `accept-encoding`, `git-protocol`, `user-agent` (defaults to `git/isomorphic-git`
  when missing or not git-like). Bodies are streamed.
- **CORS**: origins `https://hrz6976.github.io` and `http://127.0.0.1|localhost|[::1]:<port>`. Other or missing
  origins get 403. Preflight reflects requested headers, allows GET/POST/OPTIONS, `max-age: 600`.
  Responses expose every upstream header plus `content-type`, `content-length`, `etag`, `x-ds-trace-id`,
  `www-authenticate`. `set-cookie` is stripped.

The relay sees credentials in transit (`authorization`, `x-dsh-auth-token`); it does not log or store them.
Deploy it only on an account you control.

## Develop / deploy

```sh
cd relay
npx wrangler@4.40.0 dev      # local
npx wrangler@4.40.0 deploy   # uses wrangler.toml (custom domain route)
```

To allow another origin or git host, edit `ALLOWED_ORIGINS` / `GIT_HOSTS` in `src/index.js` and redeploy.
