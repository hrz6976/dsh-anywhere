# Handoff Note — 240120 · gpt · declared-image-input

## Inherited context

See 240120-gpt-locked-switching-composer.md and 240110-gpt-tested-model-selection.md. The image-read test failed when the mock listed Flash without input modalities.

## Work done this session

- [x] Match the input and output modalities in the upstream DeepSeek provider fixtures.

## Current state

Chrome now reads and presents the PNG. The picker, separate title request, VM persistence and SSH draft checks also passed on the rebuilt app.

## Open tasks for the next agent

Complete remaining browser tests.

## Key decisions

Only the mock Flash model declares image input, matching the Harness listing fixture.

## Blockers

No live provider calls.

## Suggested next step

Check the legacy ONNX path.
