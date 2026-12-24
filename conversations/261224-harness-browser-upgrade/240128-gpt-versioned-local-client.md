# Handoff Note — 240128 · gpt · versioned-local-client

## Inherited context

See 240122-gpt-checked-onnx-webgpu.md. Both live sign-in tests closed the preopened popup before reaching the platform. A disposable diagnostic build reported missing DSH_CLIENT_VERSION.

## Work done this session

- [x] Documented how to derive DSH_CLIENT_VERSION from the Harness package before bundling the client and web shell.

## Current state

Rebuilt the UI and web shell with 0.4.0-alpha.1. Both live authorization page checks passed, including rejection of a forged callback.

## Open tasks for the next agent

Finish storage checks and the full WebKit pass.

## Key decisions

Keep local builds on the browser-only path. The normal upstream build:artifacts command already sets the version.

## Blockers

No real account or completed login was used.

## Suggested next step

Keep this export when rebuilding client packages locally.
