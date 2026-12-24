# Handoff Note — 240118 · gpt · positioned-model-menu

## Inherited context

See 240110-gpt-tested-model-selection.md. Real Chrome 126 exposed the menu in the accessibility tree while rendering it below the viewport.

## Work done this session

- [x] Center the fixed model menu when the browser does not support its CSS position-area value.

## Current state

The same picker check failed on Chrome 126 with an out-of-viewport click and passed with the shell rule applied.

## Open tasks for the next agent

Retest the rebuilt bundle and older Chromium with the other fixes.

## Key decisions

Scope the CSS to the browser wrapper and the upstream data-model-menu attribute.

## Blockers

None.

## Suggested next step

Check mounted-file inference in JSPI-only Chrome.
