# DeepSeek Harness — Browser PWA (`dsh-browser`)

The upstream DeepSeek Harness `web` profile running entirely in the browser: one Dedicated Worker
hosts the unchanged Cordis tree (via upstream `@deepseek-ai/dsh-experimental-webworker-runtime`),
the page runs the stock `dsh web` client, and OPFS keeps the workspace, sessions and settings.

- **Live**: https://hrz6976.github.io/dsh/
- **Upstream pin**: sibling checkout `../deepseek-harness` (`dsh-v0.2.3-alpha.3` / `841f76d3c`, patched via `patches/deepseek-harness.patch`)

## Layout

```
src/shared/          polyfills (Symbol.dispose, …), page↔Worker control protocol, build-time RELAY
src/worker/          Worker entry: OPFS mirror, Node-shim fixes, account bridge, workspace ops, pty
src/worker/shell/    the shell: just-bash over the VFS, landlock sandbox fs, child_process routing,
                     custom commands (git, python/pip, pdftotext, zip/unzip/gzip/gunzip)
src/page/            pre-Cordis bootstrap, control client, account bridge, ZIP helpers, sandboxed run_js
plugins/browser-workspace/   UI plugin packed into the image (General → Data rows, Files-panel
                     folder menu upload/download, "Finish DeepSeek sign-in" dialog)
relay/               Cloudflare Worker CORS relay (account API + git smart-HTTP), deployed at
                     https://dsh-cors-relay.1919114.xyz
patches/             minimal patch against upstream deepseek-harness (dsh-v0.2.3-alpha.3)
scripts/             patch:upstream, build (dist/), local server (+ /oauth/callback), Pages deploy
tests/e2e.mjs        Playwright end-to-end suite (Chrome + WebKit/iPhone 13)
```

## Shell

Every process the harness starts (the agent's `bash` tool, glob/grep's `rg`, the terminal panel) runs on
[just-bash](https://github.com/vercel-labs/just-bash) in the host Worker (`src/worker/shell/`):
`node:child_process` unwraps the sandbox's `landlock-run --ro … --rw … -- <argv>` and hands the script to
just-bash with a `SandboxFileSystem` built from those grants — reads under ro∪rw, writes under rw, EACCES
otherwise (which the sandbox plugin turns into its escalation prompt). Extensions are just-bash custom
commands:

- `git` — isomorphic-git, through the sandbox fs; network via `<RELAY>/git`.
- `python3` / `python` / `pip` — Pyodide 0.29.5 (CPython 3.13), loaded from jsDelivr on first use (~5.5 MB);
  imported packages (numpy, pandas, …) load automatically, `pip install` uses micropip. Python sees the VFS
  directly through an Emscripten filesystem driver mounted at `/dsh`. It runs in the host Worker, outside the
  shell sandbox (demo scope).
- `pdftotext` — pdf.js 6.5.438 from jsDelivr, run in-thread; poppler-style CLI (`-f`, `-l`, `-nopgbrk`, `-`).
- `zip` / `unzip` / `gzip` / `gunzip` — built on `fflate`, through the sandbox fs (`tar` not yet added).

`curl` reaches anything the browser's CORS allows (just-bash's DNS-based private-IP guard is off: a browser
cannot resolve DNS). The terminal's `node-pty` is a line-disciplined shim over the same shell. just-bash's own
`js-exec`/`sqlite3` are Node-only and unavailable; `node` is not provided.

## Browser-specific fixes on top of upstream

| Problem | Fix |
|---|---|
| `Symbol.dispose is not defined` creating sessions on Safari/iOS without explicit resource management | `src/shared/polyfills.ts`, loaded first in page and Worker |
| Composer/drag-and-drop uploads failed (`ATTACHMENT_WRITE_FAILED`): VFS rejected numeric `open()` flags, `fs.constants` lacked `O_EXCL` | `patchNumericOpenFlags` in `src/worker/node-patches.ts` |
| `glob`/`grep` tools: "ripgrep provider failure" — no `rg` in the Worker; shell had no loops | just-bash runs all shell work (its `rg`, bash syntax, coreutils, jq, curl) |
| Terminal: `os.userInfo` missing, `node-pty` unimplemented, `@xterm/headless` not packed | `node-patches.ts`, `pty.ts`, extra packer `entries` |
| No git | `git` custom command on isomorphic-git, confined by the same sandbox fs |
| Account sign-in crashed: `Buffer` lacked `base64url`, `crypto` lacked `timingSafeEqual` | `src/worker/node-patches.ts` |
| Account sign-in: platform.deepseek.com has no CORS; OAuth needs a loopback redirect | relay + loopback callback rewrite + callback replay (`account-bridge.ts`, page and Worker) |
| Installing plugins failed: bundles missing from the image | build packs every optional and connector bundle (except native-only Tencent Meeting) |
| Settings edits lost on reload (`home/cordis.patch.yml` was not mirrored) | mirrored; restored only if it still carries the browser platform rows |
| Returning visitors kept a stale build | build-digest query on bootstrap/Worker/image URLs; SW revalidates navigations |
| Floating "OPFS" pill covered the send button / plugin toggles and sat above dialogs | replaced by the native `browser-workspace` UI plugin |

## Develop

```bash
npm run patch:upstream  # apply patches/deepseek-harness.patch to ../deepseek-harness (idempotent)
npm run build           # dist/ (needs a built ../deepseek-harness, or DSH_REPO_ROOT)
npm run serve           # http://127.0.0.1:4173/dsh/ — includes the /oauth/callback page
npm run typecheck
npm test                # Playwright; E2E_ENGINES=chrome|webkit, E2E_ONLY=search,upload,…
npm run deploy          # force-push dist/ to hrz6976/dsh gh-pages
```

Playwright is resolved from `PLAYWRIGHT_ROOT`, `../deepseek-harness` or `../deepseek-harness-web`.

## DeepSeek account sign-in and the relay

API keys need nothing (`api.deepseek.com` allows CORS). `platform.deepseek.com`, `harness.deepseek.com` and
git hosts send no CORS headers, so those requests go through the relay in `relay/`, fixed at build time:
`DSH_RELAY=<url> npm run build` (default `https://dsh-cors-relay.1919114.xyz`; empty disables). The relay
admits only the GitHub Pages origin and loopback origins, and only DeepSeek account paths and git smart-HTTP
to a host allowlist. Redeploy it with `cd relay && npm run deploy` (wrangler).

DeepSeek redirects sign-in only to `http://127.0.0.1:<port>/oauth/callback`. Locally the dev server's
callback page hands it to the app automatically; elsewhere the redirect lands on a dead loopback page and the
app shows a "Finish DeepSeek sign-in" dialog where you paste that address.

## Upstream patches (`patches/deepseek-harness.patch`)

Applied to `../deepseek-harness` at `dsh-v0.2.3-alpha.3` (`841f76d3c`) via `npm run patch:upstream` (5 files, +18 / -5 lines):

- `WorkerHostOptions.sink` / `hydrate` (`webworker-runtime/src/worker-host.ts`, exports in `src/index.ts`).
- WebKit/Firefox `hasIntrinsicConstructor` fix in `core/tools/src/json-schema.ts`,
  `extensions/cordis-host-runner/src/guard.ts`, `ptc-runtime/ptc-runtime-node/src/json-wire.ts`.

The Node-shim gaps fixed in `src/worker/node-patches.ts` and the missing `rg` are good upstream PR
candidates for `webworker-runtime` as well.
