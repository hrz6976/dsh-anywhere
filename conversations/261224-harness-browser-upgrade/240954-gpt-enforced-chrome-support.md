# Handoff Note — 240954 · gpt · enforced-chrome-support

## Inherited context

The fork supports Chat on Chrome 116 and the sandbox with JSPI on Chrome 126. Chrome 137 shipped JSPI by default.

## Work done this session

- [x] Added three pinned Chrome for Testing runs to the existing CI matrix and documented the local commands and version requirements.

## Current state

Real Chrome 116 passed both Chat checks. Chrome 126 with JSPI and stock 137 each passed all six model and sandbox checks. Root typecheck passed. Linux runner coverage is pending the push.

## Open tasks for the next agent

Check the pinned browser jobs after pushing.

## Key decisions

Run tagged application tests in isolated browser profiles and verify the executable major version and JSPI capability before running the tests.

## Blockers

None.

## Suggested next step

Check the pinned browser jobs after pushing.
