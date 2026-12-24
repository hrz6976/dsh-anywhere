# Handoff Note — 241113 · gpt · fixed-connector-state

## Inherited context

[The 0.4 update](../261224-harness-browser-upgrade/240108-gpt-updated-plugin-tests.md) moved switches into plugin details. Selecting bundled Feishu showed Install, which the host rejected as a duplicate.

## Work done this session

- [x] Reproduced the Install prompt for Feishu in desktop Chrome and mobile WebKit.
- [x] Let the Plugins list recognize section-owned packages with installation availability.
- [x] Verified the Feishu switch before and after reload, disabling it again, and the Install prompt for missing DingTalk.

## Current state

| File | Change |
| --- | --- |
| `patches/deepseek-harness.patch` | Pass the availability of bundled packages to the listing filter when their section owns them. |
| `tests/e2e.spec.ts` | Share navigation and cover the two connector states. |

A clean project snapshot passed typecheck, build and four Playwright cases across Chrome and WebKit. Both Harness aggregate checks, 937 focused tests, the two recorded connector web tests and clean patch replay passed.

## Open tasks for the next agent

The installed view requests its preview image directly from the static origin and gets a 404. The same URL returns the bundled SVG through the browser worker.

## Key decisions

Only the display filter needs to count the package as installed. Keep the host's profile ownership, update and uninstall rules intact.

## Blockers

None for the switch. No external Feishu account was used.

## Suggested next step

Load the installed view’s preview through the worker and check the rendered image.
