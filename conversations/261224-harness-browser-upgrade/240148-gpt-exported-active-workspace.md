# Handoff Note — 240148 · gpt · exported-active-workspace

## Inherited context

See 240145-gpt-packed-workspace-folders.md for the ZIP builder.

## Work done this session

- [x] Replaced the Settings export menu with one button tied to the current session’s workspace and its saved environment. Kept the Files action for individual folders. Documented the archive layout and global mounts.\n- [x] Verified actual ZIP downloads, re-import, same-name files after reload, a second project with a live mount, and Chat only mode.

## Current state

Web build d3db3c5187b2, typecheck and 184 unit tests passed. The focused Chrome and WebKit run passed 10 tests. All five checks using the final download helper passed. Chrome 126 with JSPI passed Settings, PWA and multi-folder export. Chrome 116 passed the Chat only export test. On 116, standard Settings and PWA scripts initially stopped at the compatibility prompt and passed after a temporary setup step chose Chat only.

## Open tasks for the next agent

No pending implementation tasks.

## Key decisions

The mount plugin already supplies shared paths on each local turn. Keeping global mappings separate prevents mount lifecycle changes from editing saved project roots or including host files in ZIPs. Imports extract into one browser folder and do not reconstruct workspace metadata.

## Blockers

None.

## Suggested next step

Use Settings → Data to export the current workspace.
