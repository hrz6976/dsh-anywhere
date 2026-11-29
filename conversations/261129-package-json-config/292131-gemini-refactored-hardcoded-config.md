# Handoff Note — 292131 · gemini · refactored-hardcoded-config

## Inherited context

- New thread (`conversations/261129-package-json-config/`). No prior handoff notes applied to this standalone cleanup task.
- Followed `AGENTS.md` principles: minimal, non-speculative config centralization without introducing extra config files or indirection.

## Work done this session

- [x] Audited the codebase (`scripts/`, `src/`, `plugins/`, `tsdown.config.ts`, `wrangler.toml`, `playwright.config.ts`) for hardcoded version pins and mutable project constants.
- [x] Added a top-level `"config"` object to `package.json` holding:
  - `upstreamRef` (`"dsh-v0.2.3-alpha.3"`)
  - `unpackableBundles` (`["@deepseek-ai/dsh-tencent-meeting"]`)
  - `pyodideVersion` (`"0.29.5"`)
  - `pdfjsVersion` (`"6.5.438"`)
  - `allowedOrigins` (`["https://dsh.1919114.xyz"]`)
  - `gitHosts` (`["github.com", "gitlab.com", "codeberg.org", "bitbucket.org", "gitee.com", "git.sr.ht"]`)
- [x] Updated all consumers to read from `package.json` (`scripts/apply-upstream-patch.sh`, `scripts/pack-dist.ts`, `tsdown.config.ts`, `src/worker/shell/commands/python.ts`, `src/worker/shell/commands/pdftotext.ts`, `src/edge/worker.js`).
- [x] Verified with `npm run typecheck`, `npm run patch:upstream`, `npm run build`, `npm run build:bundles`, Node ESM import of `src/edge/worker.js`, and `npx wrangler deploy --dry-run`.

## Current state

| File | Change |
| --- | --- |
| `package.json` | Added `"config"` section with `upstreamRef`, `unpackableBundles`, `pyodideVersion`, `pdfjsVersion`, `allowedOrigins`, and `gitHosts`. |
| `scripts/apply-upstream-patch.sh` | Reads `PINNED_REF` from `package.json` via `node -p`. |
| `scripts/pack-dist.ts` | Reads `UNPACKABLE_BUNDLES` from `package.json`. |
| `tsdown.config.ts` | Reads `pyodideVersion` and `pdfjsVersion` from `package.json` and injects `__PYODIDE_VERSION__` and `__PDFJS_VERSION__` via `define`. |
| `src/worker/shell/commands/python.ts` | Uses `__PYODIDE_VERSION__` instead of hardcoded `'0.29.5'`. |
| `src/worker/shell/commands/pdftotext.ts` | Uses `__PDFJS_VERSION__` instead of hardcoded `'6.5.438'` (including `-v` output). |
| `src/edge/worker.js` | Imports `../../package.json` with `{ type: 'json' }` for `GIT_HOSTS`, `ALLOWED_ORIGINS`, and the `USAGE` text URL. |

Note: Unrelated working-tree changes present in the repo (`AGENTS.md`, `patches/deepseek-harness.patch`, `src/page/bootstrap.ts`, `src/page/boot-progress.ts`, `src/page/boot-screen.html`, `src/shared/protocol.ts`, `src/worker/main.ts`, `vendor/deepseek-harness`) were intentionally left unstaged and untouched.

## Open tasks for the next agent

- (none) — This atomic refactoring is complete, verified, committed, and pushed.

## Key decisions

| Decision | Rationale |
| --- | --- |
| Put values under `package.json` `"config"` rather than a new config file | Standard npm field, zero extra files, directly readable by Node, bash (`node -p`), tsdown, and Wrangler. |
| Inject `pyodideVersion` and `pdfjsVersion` via `tsdown.config.ts` `define` | Matches the existing `__DSH_RELAY__` build-time injection pattern and avoids bundling `package.json` metadata into the browser worker bundle. |
| Import `package.json` directly in `src/edge/worker.js` via `with { type: 'json' }` | Works natively in both Node (`scripts/serve.mjs`) and Cloudflare Workers (`wrangler deploy --dry-run` verified). |
| Left env-overridable dev/test ports (`4173`, `4319`) and internal route paths (`/_relay`) in place | Already configurable via environment variables or structurally coupled to `wrangler.toml`/`sw.ts`; moving them would add indirection without benefit. |

## Blockers

- (none)

## Suggested next step

When bumping upstream `vendor/deepseek-harness`, Pyodide, pdf.js, allowed origins, or git hosts, update the corresponding field in `package.json`'s `"config"` block (and `wrangler.toml` if changing the Cloudflare custom domain).
