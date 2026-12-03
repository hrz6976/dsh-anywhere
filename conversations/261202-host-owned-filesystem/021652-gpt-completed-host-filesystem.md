# Handoff note · 021652 · GPT · host filesystem

## Inherited context

The final plan in `021540-claude-finalized-host-fs-impl.md` governs the OPFS cutover. The symlink appendix `021616-claude-appendix-symlinks.md` supersedes the earlier symlink restriction and removes the CPython workaround. Speed ratios are informational. The user accepted the busy single-vCPU 9p stall and capped open OPFS handles at 128.

## Work done this session

- Replaced the guest daemon, host mirror and filesystem router with one OPFS volume implementation exposed to the harness and the VM. The VM mounts `/workspaces` and `/root/.dsh` over 9p. Its private ext4 disk still holds other guest paths.
- Added two checksummed manifest slots, hard-link identity, deferred deletion for open files, crash recovery, the tab lock and a cap of 127 content handles plus one manifest handle.
- Implemented symlinks in the manifest and 9p adapter. They use no blob or access handle. Ordinary paths keep a direct map lookup. Linux resolves VM-only targets in its own namespace. Exported ZIP archives omit links.
- Restored the normal file-service and directory-picker paths, and routed FFmpeg and LibreOffice directly to the shared volumes. Added live directory invalidation for entries that Chokidar cannot follow.
- Moved browser-required rows to the installed platform patch. A Chromium end-to-end test changes the directory listing limit from a Bash tool call, observes the new limit in the Files panel and verifies it again after reload.
- Regenerated guest prebuilds after removing the filesystem daemon. The CPython 3.14.10 archive still uses the stock `os.symlink('lib', link_path)` call.

## Current state

Local commit `9e60041` contains the cutover, guest prebuilds and tests.

| Check | Result |
| --- | --- |
| Build and type checking | `npm run build` and `npm run typecheck` passed |
| Unit tests | All 26 tests passed in six suites |
| Python virtual environments | Chrome and iPhone-profile WebKit passed stock `venv` in both modes, including offline install and import in each environment |
| Guest prebuilds | `npm run prebuilds:check` passed with input SHA-256 `c876a15f21bbfa611562dcee733f1ac1a3457a0f5966f6ced017a93a30cf45c8` |
| Isolated OPFS | Chrome and iPhone-profile WebKit passed 500 MiB streaming, hash verification after reload and second-tab lock refusal |
| Integrated transfers | Chrome and iPhone-profile WebKit matched SHA-256 for a 500 MiB composer upload read by guest Python and a 160 MiB guest write. Both passed the 5 MiB + 17 byte attachment regression. |
| Symlink and browser paths | Chrome and iPhone-profile WebKit passed working and broken link listings, reload, Git symlink clone, ZIP omission and picker behavior. |
| Media and Git | Chrome and WebKit passed FFmpeg and Office bridge tests. Chrome passed immediate host edit visibility in Bash, Git change cards and index preservation. |
| Live config | Chromium observed the changed listing cap before and after page reload |

### Timing and memory

The original idle spike in `021552-gpt-blocked-host-fs.md` measured Git clone and status at 3.9–6.7× ext4 wall time in Chrome and 9.4× in WebKit. The recursive traversal measured 1.9× and 7.6× respectively. The busy Chrome Git run was stopped after 45 s versus 357 ms on ext4. Other busy workload pairs were incomplete.

| Follow-up idle workload | Engine | ext4 | 9p | 9p / ext4 |
| --- | --- | ---: | ---: | ---: |
| Warm DOCX to PDF | Chrome | 448 ms | 251 ms | 0.56× |
| Warm DOCX to PDF | iPhone-profile WebKit | 300 ms | 227 ms | 0.76× |
| Local wheel install | iPhone-profile WebKit | 6,705 ms | 7,507 ms | 1.12× |
| Pytest smoke | iPhone-profile WebKit | 8,964 ms | 8,908 ms | 0.99× |

The pip and pytest ratios were measured on the disposable Phase 0 mount before the final symlink design. Stock Python behavior was checked in the application separately.

In an isolated real Worker, seven runs of 100,000 `statSync` calls each gave Chrome medians of 15.9 ms for ordinary paths before a symlink existed, 15.2 ms after adding one and 45.7 ms through the link. WebKit gave 16, 12 and 40 ms respectively. Link resolution added about 0.3 µs of host CPU time per call in this microbenchmark.

The baseline composer in Chrome grew the host Worker’s managed heap by 1.42, 1.54 and 5.30 MiB for 50, 160 and 500 MiB. The previous hash shim held chunks until digest and added roughly 1 GiB in backing allocations to the 500 MiB run. Changing the hash shim to incremental SHA and reusing the upload read buffer removed the retained payload.

| Integrated Chrome probe | Peak managed JS heap delta | Peak backing-storage delta | Managed / backing delta after collection |
| --- | ---: | ---: | ---: |
| 500 MiB composer | +3.40 MiB | +194.06 MiB | +0.19 / 0.00 MiB |
| 160 MiB composer | +2.85 MiB | +92.06 MiB | +0.18 / 0.00 MiB |
| 160 MiB 9p guest write | +3.77 MiB | +180.76 MiB | +0.07 / -0.01 MiB |

This table uses Chrome DevTools `Runtime.getHeapUsage` on the host Worker with explicit collection before and after each run and periodic collection during the probe. A separate 500 MiB run with ordinary collection showed about +267 MiB at the sampled backing-storage peak. Managed and retained memory stayed close to the baseline. Peak backing storage varied and grew transiently during transfers. The simulator in the original spike passed the scratch 500 and 160 MiB transfers. The integrated app was tested with desktop WebKit under an iPhone profile. Physical-device peak memory remains unmeasured.

## Key decisions

| Decision | Rationale |
| --- | --- |
| Represent symlinks in the manifest | Both host and guest can use their normal path resolution while each link consumes only metadata. |
| Keep incremental hashing and bounded read buffers | The original Worker hash shim retained the upload until digest. The current path consumes each chunk before requesting the next one. |
| Verify HMR through the workspace listing cap | This setting has a visible runtime result in the web profile and can be exercised again after reload. |

## Open tasks for the next agent

- Measure physical iPhone peak memory when hardware is available. Repeat the integrated 500 MiB composer upload and 160 MiB guest write while recording the device’s process footprint.

## Blockers

Physical iPhone hardware was unavailable.

## Suggested next step

Use a fresh browser profile when evaluating the new layout. Existing profiles require the site-data reset documented in the README.

