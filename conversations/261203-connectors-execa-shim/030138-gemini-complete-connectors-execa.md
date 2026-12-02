# Handoff Note — 030138 · gemini · complete-connectors-execa

## Inherited context

- New thread (`conversations/261203-connectors-execa-shim/`). Referenced prior notes (`conversations/261127-browser-harness-port/290110-gemini-claude-session-overview-and-architecture.md` and `conversations/261129-package-json-config/292131-gemini-refactored-hardcoded-config.md`) for `unpackableBundles` history (`@deepseek-ai/dsh-tencent-meeting` was excluded due to ~50 MB macOS/Windows native binaries).
- Followed `AGENTS.md`: minimal upstream patches, no Node.js/pnpm inside the Linux VM, reuse existing `unkernel` and lazy-prebuild machinery.

## Work done this session

- [x] Diagnosed why adding official connectors threw an `execa` error: upstream `webworker-runtime` stubs `execa` with `notImplementedFail`, `apps/cli/package.json` does not list `CONNECTOR_BUNDLES` in `installation.dependencies`, and `connectors-store.ts` treated bundles without `bundle.installed === true` as `'missing'`, forcing `pnpm` install calls.
- [x] Exposed packed connector bundles as shipped (`availability: 'installation'`) bundles by augmenting the installation manifest in `scripts/pack-dist.ts` and patching `statusOf()` in `vendor/deepseek-harness/packages/experimental/client-ui-connectors/src/client/connectors-store.ts` (rebuilt client bundle and saved into `patches/deepseek-harness.patch`).
- [x] Implemented a lightweight VM-backed `execa` shim (`src/worker/execa.ts`) registered in `src/worker/node-patches.ts` (`table.execa`) for CLI commands (`git`, `gh`, `glab`, etc.) running inside the Alpine Linux VM (`getLinuxVm().spawn(...)`), without adding Node.js/pnpm to the VM.
- [x] Added unit tests in `tests/unit/execa.test.ts` (9/9 passing).
- [x] Audited all 27 `OPTIONAL_BUNDLES` + `CONNECTOR_BUNDLES`, verified that both `@larksuite/cli` (`lark-cli 1.0.97`, 13 MB Go binary) and `@wecom/cli-linux-arm64` (`wecom-cli 1.3.4`, 4.4 MB Rust binary) are statically linked AArch64 ELF binaries with browser-friendly web/QR/device-auth flows, and bundled them into a single lazy-downloaded guest prebuild `prebuilds/connectors.tar.gz` (16.66 MB) via `scripts/pack-connectors.ts`.
- [x] Updated `src/worker/vm/package-install.ts` so `connectors` does not trigger downloading `python.tar.gz` first, seeded `/root/.dsh/bin/{lark-cli,wecom-cli}` wrappers in `src/worker/main.ts`, and configured `{ id: 'feishu', config: { binDir: '/root/.dsh/bin' } }` and `{ id: 'wecom', config: { binDir: '/root/.dsh/bin' } }` in `scripts/pack-dist.ts`.
- [x] Pruned the 5 truly desktop/OS-only bundles (`@deepseek-ai/dsh-tencent-meeting`, `@deepseek-ai/dsh-dingtalk`, `@deepseek-ai/dsh-cua-bundle`, `@deepseek-ai/dsh-cua-mcp`, `@deepseek-ai/dsh-office-frame-forwarding-bundle`) via `package.json` `config.unpackableBundles` and filtered them out of the packed installation manifest (reducing `vfs-image` from 12.84 MB to 11.97 MB compressed).
- [x] Verified with `npm run prebuilds:connectors`, `npm run typecheck`, `npx vitest run --config vitest.config.ts tests/unit/execa.test.ts`, and `npm run build`.

## Current state

| File | Change |
| --- | --- |
| `src/worker/execa.ts` | New VM-backed `execa` shim supporting `cwd`, `env`/`extendEnv`, `input`, `stdout`/`stderr` (`pipe`/`ignore`/`inherit`/`{ file, append }`), `encoding: 'utf8' \| 'buffer'`, `stripFinalNewline`, `buffer`, `maxBuffer`, `timeout`, `cancelSignal`, `killSignal`, `reject`, streaming pipes + `nodeChildProcess` `'exit'`, and clean `ENOENT`. |
| `src/worker/node-patches.ts` | Registered `table.execa = () => execaModule`. |
| `tests/unit/execa.test.ts` | 9 unit tests covering all `execa` shim behaviors. |
| `scripts/pack-connectors.ts` | New build script fetching pinned static AArch64 `lark-cli` (SHA-256 verified against `checksums.txt`) and `wecom-cli`, packing `prebuilds/connectors.tar.gz`. |
| `prebuilds/connectors.tar.gz` | Generated 16.66 MB lazy guest prebuild containing `usr/bin/lark-cli` and `usr/bin/wecom-cli`. |
| `src/worker/vm/package-install.ts` | Skips auto-preparing `python` when launching `connectors` binaries. |
| `src/worker/main.ts` | Seeds executable `/root/.dsh/bin/{lark-cli,wecom-cli}` wrappers in OPFS (`DSH_HOME`) so Worker VFS `accessSync` succeeds and VM execution delegates to `/usr/bin/{lark-cli,wecom-cli}`. |
| `scripts/pack-dist.ts` | Filters `unpackableBundles` from installation manifest, adds packed `CONNECTOR_BUNDLES` to installation manifest, adds `feishu`/`wecom` `binDir` patches, publishes `connectors.tar.gz`, and emits merged `index.<hash>.json`. |
| `package.json` | Updated `config.unpackableBundles` (5 unrunnable bundles) and added `prebuilds:connectors` script. |
| `patches/deepseek-harness.patch` | Saved 1-line upstream patch to `packages/experimental/client-ui-connectors/src/client/connectors-store.ts` (`availability === 'installation'`). |
| `.gitignore` | Added `/prebuilds/.connectors-*/`. |

## Open tasks for the next agent

1. **Live browser E2E test of all 5 enabled connectors**:
   - Toggle **Notion**, **Linear**, and **Tencent Docs** in the Connectors tab and verify their MCP OAuth redirect/callback flow and Wisp tunneling end-to-end (check whether MCP OAuth needs any callback rewriting similar to `src/worker/account-bridge.ts`).
   - Toggle **Feishu** and **WeCom**, trigger their first CLI check/sign-in, and verify `dsh-prepare connectors` lazily downloads `connectors.<hash>.tar.gz` and executes `lark-cli` / `wecom-cli` cleanly inside `unkernel`.
2. **Upload new R2 objects on deploy**: Remember `npm run deploy` (`upload:r2` + `wrangler deploy`) will upload `connectors.<hash>.tar.gz` and the updated `index.<hash>.json` to R2.

## Key decisions

| Decision | Rationale |
| --- | --- |
| Expose packed connectors as `availability: 'installation'` rather than running `pnpm` in the VM | Running `pnpm` in `unkernel` would require shipping Node+pnpm (~30–50 MB), runtime ESM lowering for `module-loader.ts`, and profile `node_modules` resolution; toggling shipped bundles uses `setBundleEnabled` with zero `execa`/`pnpm` overhead. |
| Scope `src/worker/execa.ts` to VM CLI commands only (no Node.js) | Covers all real CLI callers (`git` in `plugin-market`/`plugin-manager`, `gh`/`glab` in forge) cleanly in ~250 lines without VM bloat. |
| Pack `lark-cli` + `wecom-cli` into a single lazy `prebuilds/connectors.tar.gz` merged into `index.json` at `pack-dist.ts` time | Both are static AArch64 ELF binaries (13 MB + 4.4 MB) with browser-friendly device/QR auth; merging at `pack-dist.ts` time avoids touching `guest-prebuilds.ts` / rebuilding `alpine-core.erofs` with Zig. |
| Keep `forge-bundle` and `plugin-market-bundle` packed while pruning CUA, DingTalk, Tencent Meeting, and Office frame forwarding | The 5 pruned bundles rely on macOS/Windows native binaries or Electron IPC; the remaining 15 optional bundles and 5 connectors are browser/VM-compatible. |

## Blockers

- (none)

## Suggested next step

Start the local dev server (`npm run serve` or `npm run dev:edge`), open the Plugins → Connectors tab in Chrome, and test enabling Notion/Linear/Tencent Docs (MCP OAuth) and Feishu/WeCom (lazy `connectors.tar.gz` fetch + CLI check).
