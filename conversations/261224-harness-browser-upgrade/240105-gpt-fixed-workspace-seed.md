# Handoff Note — 240105 · gpt · fixed-workspace-seed

## Inherited context

See 240104-gpt-updated-harness.md. Harness 0.4 stores a workspace’s directories in its default environment.

## Work done this session

- [x] Seeded version 3 records for new OPFS homes, protected existing README files with exclusive creation and tested adding a second folder.

## Current state

The new unit test reproduced a replaced README when the registry was missing. All ten OPFS unit tests then passed. Chrome preserved both folders across reload. A separate Chrome 159 check upgraded two real 0.3.0-rc.1 workspaces with 144 files, ZIP contents and chat history.

## Open tasks for the next agent

Check ZIP export labels against the main directory.

## Key decisions

An existing registry remains under Harness control. Only EEXIST is expected when creating the starter file, so other storage errors propagate.

## Blockers

The cross-version profile test disabled service workers to control the build switch.

## Suggested next step

Rebuild the browser bundle and exercise the first boot and persistence tests again.
