# Handoff Note — 240133 · gpt · flushed-direct-commands

## Inherited context

See 240128-gpt-versioned-local-client.md. On Chrome 126 and 159, reloading immediately after a low-level vmExec write could lose it until the delayed OPFS save. The ordinary shell tool already passed.

## Work done this session

- [x] Default the browser control operation to syncAfter and remove the explicit option from the immediate reload regression test.

## Current state

Chrome 126 with JSPI and Chrome 159 retained the file and link without requesting a flush. The full WebKit run passed the prior explicit-flush case.

## Open tasks for the next agent

Retest the default on WebKit after its suite releases the shared OPFS profile.

## Key decisions

Only the external command boundary defaults to synchronization. Internal probes are unchanged. A caller may still opt out with syncAfter set to false.

## Blockers

A forced page close during an unfinished command is outside the guarantee.

## Suggested next step

Run final cross-engine verification and confirm the recorded vendor patches.
