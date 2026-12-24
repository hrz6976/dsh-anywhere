# Handoff Note — 241135 · gpt · encrypted-dsh-backups

## Inherited context

[Workspace ZIPs](241128-gpt-restored-workspace-zips.md) are for copying project files. The user also wants to save DSH sessions, settings and credentials.

## Work done this session

- [x] Add a separate password-protected DSH backup in Settings → Data. Both Restore and Upload recognize the backup ZIP.
- [x] Preserve the browser filesystem, modes and links. Validate the decrypted tree, write fresh blobs and publish the new OPFS manifest after staging succeeds.
- [x] Test restoration into a different storage instance, damaged ciphertext, an incorrect password and a simulated quota error.

## Current state

| Files | Change |
| --- | --- |
| Browser workspace plugin, page control and ZIP reader | Offer backup and explicit replacement with a password and reload. |
| Worker state-backup, OPFS, main and shared protocol | Encrypt the compressed profile with Web Crypto and restore using the existing manifest slots. |
| README, state-backup unit tests and browser tests | Document the scope and verify profile recovery. |

The project snapshot passed typecheck, build, all 193 unit tests and nine Chrome and WebKit cases. A disposable Chrome profile reopened a saved conversation from the sidebar. Both browsers recovered a workspace file and the original test API key after a reset and new onboarding. No live credentials were used.

## Open tasks for the next agent

Verify the production workflow for the two commits.

## Key decisions

The backup covers persistent `/root` and `/workspaces`. External mounts, SSH connections, mesh identities, browser-only UI preferences and Linux system storage are separate. Restore replaces the local profile. Uploading an ordinary workspace ZIP is additive.

## Blockers

Large profiles need memory for compression and encryption and space for staged files. Live third-party account sessions were not tested.

## Suggested next step

For a release, check large backups on a physical iPhone with constrained storage.
