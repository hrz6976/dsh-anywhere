# Browser UX bug hunt

## Inherited context

The port uses the upstream Worker runtime, an origin-private workspace, and a service worker for offline startup. The Phase 1 handoff recorded an IndexedDB fallback for ephemeral WebKit. The working tree has since moved persistence into src/worker and browser settings into the browser-workspace plugin.

## Reproduced issues

1. **Reload loses workspace data in ephemeral WebKit.** Launch a nonpersistent WebKit context with the iPhone 13 preset. Import a file with the same importFiles operation used by Settings. Read it successfully, reload the same tab, and read it again. The second read returns null. storageStatus reported memory. createDurableMirror falls through to MemoryOnlyMirror when the OPFS probe fails. The English storage message describes loss on closing the page. Reloading alone is sufficient.
2. **An already-open second tab downloads an incomplete workspace ZIP.** Open Settings in two Chrome tabs in the same profile and workspace. Import twotabs.txt in tab A with the Settings file picker and wait for confirmation. Download the ZIP from each tab. A contains README.md and twotabs.txt. B contains only README.md. Reload B and the file is present. Each tab starts a dedicated Worker and exportWorkspace walks its own in-memory file tree. This matters when using the recommended export before clearing browser data.
3. **Storage usage stays stale after a successful Settings import.** In persistent desktop Chrome and iPhone-sized WebKit, open General Settings and import a 4096-byte text file. The import confirmation appears but the adjacent storage row continues to show 12 files and 8.9 KB. The worker reports 13 files and 13,177 bytes. StorageRow reads storageStatus only on mount.

## Checks and current state

- Rebuilt the current working tree with npm run build and served it under /dsh/ on loopback. Chrome successfully rendered a live DeepSeek-V4.1-Flash text reply using a temporary browser profile seeded with the authorized account credentials. Both engines listed Flash and Pro. Chrome reloaded the composer offline after service worker activation.
- Selected existing Chrome scenarios passed for boot, scripted turn, composer upload, search, settings, and persistence. WebKit boot and upload passed. On the first pass WebKit settings and persistence timed out during onboarding. On a separate port persistence passed and settings reached a hidden More control. Opening the mobile sidebar, account menu, Settings, and General Settings manually through Playwright worked. The onboarding timeouts remain unexplained. Devices were emulated.
- This was a diagnostic pass. Application sources were not edited. The dev server was started on port 4526. Credentialed profiles were temporary and removed after their runs.

## Open tasks

Prioritize reload durability, then ensure a workspace backup includes changes saved from another open tab. Refresh the usage row after import. Update the mobile settings scenario to open the sidebar and account menu, then explicitly select General Settings. Investigate the intermittent onboarding timeout separately.

## Blockers

Physical iPhone behavior was not exercised.
