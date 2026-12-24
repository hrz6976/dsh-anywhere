# Handoff Note — 240110 · gpt · tested-model-selection

## Inherited context

See 240110-gpt-fixed-auxiliary-cancellation.md. The old browser fixtures provided no model with advertised Anthropic Messages support.

## Work done this session

- [x] Shared the mock between VM acceptance and browser flows. Exposed Flash and Pro with capabilities, echoed the requested model and checked both requests and the visible title.

## Current state

Focused Chrome run passed with Pro selected and Flash resolving the title. All model traffic is mocked.

## Open tasks for the next agent

Complete the full suite.

## Key decisions

Use named model entries to avoid a dependency on built-in display names.

## Blockers

No live provider or billing checks.

## Suggested next step

Check direct VM command writes across a fast reload.
