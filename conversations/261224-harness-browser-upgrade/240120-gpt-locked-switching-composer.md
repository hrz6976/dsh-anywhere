# Handoff Note — 240120 · gpt · locked-switching-composer

## Inherited context

See 240118-gpt-positioned-model-menu.md. A rapid paste and Enter after New session reached the previous chat once in ten trials. The old and new pins both awaited session creation before replacing the main selection.

## Work done this session

- [x] Expose the pending workspace navigation to the existing composer and disable the main input until completion, rejection or cancellation. Updated the tests for the preset argument in the existing browser patch.

## Current state

All 181 workspace service and conversation skeleton tests passed. With build 365ea8631f1d six Chrome trials locked the old input within 1–6 ms and delivered normal input to a fresh session after the switch.

## Open tasks for the next agent

Complete the aggregate check and browser run.

## Key decisions

Use a transient workspace flag so draft storage, embedded conversations and the model error block retain their own behavior.

## Blockers

Typing during the disabled interval is ignored.

## Suggested next step

Retest with the rest of the compatibility changes.
