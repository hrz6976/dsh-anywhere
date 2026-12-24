# Handoff Note — 241047 · gpt · fixed-sidebar-mounts

## Inherited context

Fast-forwarded main from 5ac365d to 60a1f46 and applied the tracked patch to Harness e018ed8b9. See ../261224-harness-browser-upgrade/240105-gpt-fixed-workspace-seed.md for saved environments and ../261216-local-folder-mounts/171122-gpt-simplified-folder-list.md for shared mounts.

## Work done this session

- [x] Add the selected mount path once to the session workspace’s environment. Keep Settings additions independent of workspaces.
- [x] Remove matching secondary directories on eject. Keep ZIP export and PTC restricted to browser storage.
- [x] Verify directory checks, workspace isolation, reload, permission modes and browser-only exports.

## Current state

| Files | Change |
| --- | --- |
| `plugins/local-mounts`, `src/page/local-mounts.ts` | Apply the selected alias after the worker accepts the mount. |
| `src/worker/main.ts`, `mounts.ts`, `mounted-files.ts` | Mirror active mount names as empty directories for synchronous validation. |
| `plugins/browser-workspace`, `plugins/linux-runtime`, `src/worker/modules/edge/index.ts` | Filter exports and PTC mounts to browser volumes. |
| `README.md`, `tests/e2e.spec.ts`, `tests/unit/{opfs-vfs,edge-plugins}.test.ts` | Document both entry points and cover the behavior. |

Two Chrome tests reproduced the original omission. Adding the paths exposed a synchronous directory check that blocked agent writes. With the fix, an isolated copy of the staged sources passed type checking, prebuild verification, the web build, 189 unit tests and eight focused Chrome tests. Set DSH_REPO_ROOT to the real Harness path when using a symlinked checkout.

## Open tasks for the next agent

Check the main workflow through deployment for this commit.

## Key decisions

Use the session’s workspace ID and saved environment, preserving directory order. Eject removes secondary references because the shared alias can be reused. Disabling the plugin preserves the mappings. File contents remain behind asynchronous browser handles.

## Blockers

The original working tree includes unrelated edits and an untracked `tests/unit/remote-transport.test.ts` with missing imports. These stayed out of the staged snapshot. The OS picker was substituted in Chrome, including for the real temporary directory test.

## Suggested next step

Verify the deployed build ID against the successful GitHub Actions build.
