# Handoff Note — 241128 · gpt · restored-workspace-zips

## Inherited context

[Multi-folder export](../261224-harness-browser-upgrade/240145-gpt-packed-workspace-folders.md) grouped roots into a ZIP. Upload always registered one directory.

## Work done this session

- [x] Add Export all and a manifest for workspace titles and ordered folder groups.
- [x] Import into a new directory and let the user choose how to group ordinary folder-only ZIPs.
- [x] Test round trips with colliding names, shared main folders, empty roots and reload.

## Current state

| Files | Change |
| --- | --- |
| Browser workspace plugin, bootstrap and workspace-zip | Export all and restore group membership using the workspace controller. |
| Worker main and workspace operations | Reserve fresh directories and preserve directory entries. |
| README and ZIP and browser tests | Document and verify the import choices. |

Five ZIP unit tests passed. A clean project snapshot passed typecheck, build and six Playwright cases across Chrome and mobile WebKit.

## Open tasks for the next agent

Add a password-protected option for sessions, settings and saved DSH credentials.

## Key decisions

Plain single-folder downloads remain flat. The manifest can only refer to top-level folders inside its ZIP. Exported browser folders exclude mounted folders and the DSH profile.

## Blockers

None.

## Suggested next step

Test backup recovery against a separate profile, including wrong passwords and failed writes.
