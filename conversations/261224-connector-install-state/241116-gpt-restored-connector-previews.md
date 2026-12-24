# Handoff Note — 241116 · gpt · restored-connector-previews

## Inherited context

[The connector state fix](241113-gpt-fixed-connector-state.md) restored Feishu’s installed view. Its preview requested the host image from the static site, which returned 404.

## Work done this session

- [x] Confirmed the browser worker returns the bundled SVG for the same request.
- [x] Used the page’s existing fetch transport for plugin detail images and released the object URL when the image unmounts.
- [x] Checked the rendered Feishu preview after reload in Chrome and mobile WebKit. DingTalk’s static preview still loads.

## Current state

| File | Change |
| --- | --- |
| `patches/deepseek-harness.patch` | Load host-backed previews through the worker in the browser build. |
| `tests/e2e.spec.ts` | Check loaded images for installed and missing connectors. |

The new preview assertion failed on Feishu before the fix. The clean build, typecheck, four browser cases, 937 focused Harness tests, two upstream connector web cases, both aggregate checks and patch replay passed after the fix.

## Open tasks for the next agent

Check the push workflow and the deployed build.

## Key decisions

Use the same host route as the rest of the Plugins page. The worker already serves localized previews. Static assets retain their URL.

## Blockers

None.

## Suggested next step

When updating Harness, check whether the plugin view handles worker images upstream and retire this patch if it does.
