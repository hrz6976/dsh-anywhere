# Handoff Note — 290013 · claude · fixed-browser-pwa

## Inherited context

Read every note in this thread through `282157-gemini-deployed-github-pages-pwa.md`, plus `282300-gpt-diagnosed-workspace-ux.md`, which another agent wrote against this working tree mid-session. Locked in from earlier notes:
- The app runs the unchanged upstream `web` profile inside `@deepseek-ai/dsh-experimental-webworker-runtime`.
- OPFS persists the data.
- It deploys to GitHub Pages at `https://hrz6976.github.io/dsh/`.

The user's reported bugs:
- account login broken
- `Symbol.dispose is not defined` when creating sessions
- permissions "not taking effect"
- uploads failing
- glob failing
- the terminal error `userInfo is not a function`
- plugin installs failing
- the floating OPFS pill looking out of place
- a stale deployed build

## Work done this session

- [x] **Polyfills.** `src/shared/polyfills.ts`: Symbol.dispose, Symbol.asyncDispose, SuppressedError, Promise.withResolvers, Array.fromAsync. Loaded first in both the page and the Worker.
- [x] **Node-shim gaps** (`src/worker/node-patches.ts`):
  - Buffer `base64url`; this was the cause of the sign-in crash.
  - `crypto.timingSafeEqual` and `os.userInfo`.
  - Numeric `open()` flags and `O_EXCL`; this was the cause of upload `ATTACHMENT_WRITE_FAILED`.
- [x] **Account sign-in.**
  - `platform.deepseek.com` and `harness.deepseek.com` have no CORS, so a Cloudflare relay forwards them. It's in `relay/`, deployed at `https://dsh-cors-relay.1919114.xyz`, with an origin allowlist and a git smart-HTTP host allowlist.
  - The relay URL is set at build time (`DSH_RELAY`); there is no UI setting.
  - The `startSignIn` RPC is rewritten to a loopback callback origin on non-loopback pages.
  - The callback is replayed into the web server listener with its real Host header.
  - Local dev: the `/oauth/callback` page broadcasts it back to the app. On Pages: a native "完成 DeepSeek 登录" (finish sign-in) paste dialog.
- [x] **Shell = just-bash** (`src/worker/shell/`).
  - `node:child_process` unwraps `landlock-run` and runs bash and just-bash commands in-process.
  - `SandboxFileSystem` reproduces the landlock grants, with EACCES on denial.
  - `git` is a just-bash custom command on isomorphic-git, confined by the same filesystem.
  - The terminal's `node-pty` is a shim over just-bash (`src/worker/pty.ts`).
  - `@xterm/headless` and `@xterm/addon-serialize` are added via packer `entries`.
- [x] **Native UI plugin.** `plugins/browser-workspace`, built and packed by `scripts/build.ts` with a Loader row in the home patch. It provides:
  - General → 数据管理 (data management) rows: status, import, export, clear.
  - Files panel: right-click a folder for upload here / download as ZIP.
  - The sign-in dialog.
  - The floating pill is removed.
- [x] **Default workspace** is `~/workspaces/default`, i.e. `/dsh/home/workspaces/default`.
- [x] **OPFS-only storage.** The IndexedDB fallback is removed; there's a memory fallback with a notice. `home/cordis.patch.yml` is now mirrored, and restored only if it still contains the browser rows.
- [x] **Image packs** every optional and connector bundle, except native-only Tencent Meeting: 15.5 MB compressed. Plugin installs now resolve.
- [x] **Stale deploys.**
  - Bootstrap, Worker and image URLs carry `?v=<digest>`.
  - The Service Worker revalidates navigations (`cache: 'no-cache'`), so GitHub Pages' 10-minute HTML cache no longer pins an old build.
  - `open-in-app/apps` is served statically, which removes the 404.
- [x] **Tests.** Gemini's credential-injecting tests are replaced by `tests/e2e.mjs`:
  - Chrome (15 scenarios) uses a scripted model via `page.route`.
  - WebKit (5 scenarios) resets storage before each scenario.
  - All 20 pass.
- [x] **Deployed** build `ad7322ef6211`. Verified live: boot, `git clone` through the relay, a bash loop, the terminal, the authorize page and the paste dialog.
- [x] Follow-ups: live git progress in the terminal; curl fixed (`denyPrivateRanges: false`); `python3`/`pip` (Pyodide + VFS-backed Emscripten FS, host realm by user decision) and `pdftotext` (pdf.js in-thread, auto-start patched) as just-bash commands; e2e scenarios `curl`, `python`, `pdftotext` added.
- [ ] Nothing is committed. The branch `browser` working tree holds all changes.

## Current state

| Path | Change |
| --- | --- |
| `src/shared/{polyfills,protocol}.ts` | new; `RELAY` build constant |
| `src/page/{bootstrap,control,account-bridge,workspace-zip,sandbox-eval}.ts` | page side (bootstrap rewritten, `browser-panel.ts` deleted) |
| `src/worker/{main,opfs-mirror,node-patches,account-bridge,workspace-ops,pty}.ts` | Worker side |
| `src/worker/shell/{vfs-fs,sandbox-fs,runner,child-process}.ts`, `shell/commands/git.ts` | just-bash shell |
| `plugins/browser-workspace/` | native UI plugin (`lib/` is build output, gitignored) |
| `relay/` | Cloudflare Worker, written by a subagent and deployed with wrangler 4.40.0 |
| `scripts/build.ts`, `scripts/serve.mjs` | plugin build and pack, `entries`, `define`, versioned URLs, SW changes; serve keeps only `/oauth/callback` |
| `tests/e2e.mjs` | new suite (old `verify-*.mjs` deleted) |
| `package.json` | deps: `isomorphic-git@1.44.13`, `diff@9.0.0`, `just-bash@3.6.0`; scripts `typecheck`/`test` |

Commands: `npm run build && npm run typecheck && npm test && npm run deploy`.

**Not mine.** `AGENTS.md`, the file `md` (a stray pico-editor terminal dump) and the GPT note were created by another agent or the user. I left them untouched.

## Open tasks for the next agent

1. **Multi-tab safety (highest).** Each tab boots its own Worker and VFS over the same OPFS directory, so an older tab can overwrite newer data and export stale ZIPs; see the GPT note, issue 2. Make one tab the owner (Web Locks `navigator.locks.request('dsh-browser-host', …)`), and have other tabs show "open in another tab" or take over on request.
2. **Permissions report.** The user said permissions "don't take effect", but every mode tests correctly for `write`/`edit`/`apply_patch`/bash/git. Ask for exact repro steps; they may have been on the stale deploy.
3. **React error #157 on the live site.** Reported by the user and never reproduced. Ask for the steps and browser.
4. **just-bash gaps.**
   - `exec` and `execFile` in `child-process.ts` still use upstream's shell; only `spawn` is routed.
   - Output is not streamed: just-bash returns when the command finishes.
   - `rg --sort=modified` maps to `path`.
5. **Node** is not provided. Blockers found: the runtime's module loader expects pack-time-transformed CJS (ESM needs the acorn transformer bundled), no native addons/child_process; `npm install` would be a separate feature. Python/pdftotext run outside the shell sandbox (user accepted for the demo).
6. **WebKit-only gaps** in the suite: the model-driven scenarios are Chrome-only, because WebKit doesn't route Worker fetches through `page.route`. Physical iPhone testing is still outstanding.
7. **Upstream PR candidates**, all in `webworker-runtime`:
   - `WorkerHostOptions.sink`/`hydrate` (already patched locally in `../deepseek-harness`).
   - The `hasIntrinsicConstructor` fix.
   - Buffer `base64url`, numeric open flags, `os.userInfo`.
   - Make the packer pick up `createLazyRequire` targets.

## Key decisions

| Decision | Rationale |
| --- | --- |
| just-bash in the host Worker instead of upstream's mini-shell in child Workers | The user rejected per-command polyfills. just-bash gives real bash syntax and coreutils, works without SharedArrayBuffer (iPhone), and uses our VFS directly, binary included. BrowserPod was rejected as proprietary and metered with a separate filesystem; Wasmer needs COOP/COEP plus a separate filesystem. |
| Keep `landlock-run` grants as the policy source, enforced as one just-bash `IFileSystem` | The upstream sandbox plugin computes grants and parses EACCES for escalation prompts; one filesystem wrapper confines every command, including custom ones. |
| Relay fixed at build time, no UI | User request. |
| Relay restricted by origin and git host/path allowlists | Prevents an open proxy; account tokens transit it, so it is self-hosted. |
| Native UI plugin rather than a floating widget | The user wanted it to blend in. Slots used: `settings.general.group.data.item`, `contextMenus` (`directory`), `shell.overlay`. |
| Default workspace `~/workspaces/default`; the image-era `/dsh/workspace` is still persisted | User request; existing users' data is not silently dropped. |

## Blockers

- (none)

## Suggested next step

Ask the user whether to commit this working tree on `browser`, then implement the single-tab owner lock (open task 1).
