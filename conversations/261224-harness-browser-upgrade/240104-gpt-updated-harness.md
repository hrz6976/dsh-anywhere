# Handoff Note — 240104 · gpt · updated-harness

## Inherited context

The browser uses a patched Harness checkout and a persistent OPFS home. The previous pin was 9e7a09556. The compatibility baseline is in ../261223-legacy-chromium-compat/231515-gpt-added-exnref-guidance.md.

## Work done this session

- [x] Rebased the browser patch onto dsh-v0.4.0-alpha.1, kept SSH placeholders out of the local folder UI and adapted picker, PDF, workspace and subagent checks.

## Current state

The web build, project typecheck, both Harness aggregate checks, and patch replay passed. Focused Chrome tests passed for touch Word preview, directory selection and both subagent paths. The worker log sink mock now provides the effect method used by the browser host.

## Open tasks for the next agent

Check older profiles in a disposable origin and finish the full Playwright run.

## Key decisions

Use the built-in Harness storage upgrade. Version 3 workspace and schedule records cannot be opened in 0.3.

## Blockers

The full native build lacks Node development headers and compatible Swift tools. The documented browser build succeeded.

## Suggested next step

Exercise a fresh workspace and a saved multi-folder workspace after reload.
