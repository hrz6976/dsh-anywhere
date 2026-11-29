# Cold boot progress and measurement

## Inherited context
Offline installation already reuses the host's image download. Preserve that behavior and measure cold boot through UI handoff, not window load.

## Changes
HTML now paints a boot panel before the module handshake. The worker counts actual compressed bytes on the existing stream and sends throttled updates on the control channel. The page switches labels at real phase boundaries and yields to the upstream renderer or its failure report. DevTools timings expose the same boundaries.

## Measurements
Sequential fresh Chrome and Edge profiles, local reverse proxy pacing archive chunks (12 ms per chunk), one run per browser. Times in seconds; these are diagnostics, not production percentiles.

| Phase | Chrome | Edge |
| --- | ---: | ---: |
| Navigation to archive start | 0.20 | 0.33 |
| Archive stream through EOF | 3.31 | 3.57 |
| Final unpack/mount and workspace hydration | 0.09 | 0.10 |
| Host startup and connection | 0.58 | 0.71 |
| Client plugin startup to UI mount | 0.94 | 1.06 |
| Composer observed visible, from navigation | 5.57 | 5.92 |

Both runs observed partial bytes before EOF, one origin archive GET through SW install, and a visible composer after offline reload.

## Next step
Record the same timings on production and a populated workspace. The local run points first to compressed image size and second to plugin startup, not empty-workspace restoration.
