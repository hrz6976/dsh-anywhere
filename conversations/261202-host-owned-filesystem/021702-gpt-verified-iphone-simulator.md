# Handoff note · 021702 · GPT · iPhone simulator

## Inherited context

The cutover in commit `9e60041` passed the desktop browser acceptance tests. The user connected an iPhone Air, enabled Safari Web Inspector and Remote Automation, then authorized an Xcode simulator run because the Wi-Fi network isolates clients. See `021652-gpt-completed-host-filesystem.md` for the earlier results and memory definitions.

## Work done this session

- Created a Safari WebDriver session on the physical iPhone Air running iOS 27.2.1. Instruments also successfully recorded a short Activity Monitor session on the device.
- Tried to load the local HTTPS build on the physical phone. The navigation timed out on the isolated Wi-Fi network. No transfer ran on the physical device.
- Tested the packaged app in Safari 27.2 on the Xcode iPhone 17 simulator. A loopback-only test server injected a test driver and mocked the model catalog for onboarding. The driver staged a disk-backed 500 MiB file in OPFS and fed it to the composer file input. The application handled staging and publication using its usual upload path.
- Verified both published files with `sha256sum` in the Linux guest. The guest write used `dd conv=fsync`. Both tests completed twice.

## Current state

| Check | First run | Measured run |
| --- | ---: | ---: |
| Composer upload, 500 MiB | 4.39 s | 4.04 s |
| Linux guest write and fsync, 160 MiB | 0.56 s | 0.52 s |

The upload duration ends at the first observed published file of the expected size. The table excludes checksum time. The 500 MiB SHA-256 was `a08a92258f621b55d08ad1e84c90c2ea6286fc6b6c9a4dfa7156afb16c190170`. The 160 MiB SHA-256 was `61b5d2e238243a70dd9e9ad76225379515134a2531f374f960f5c6b5cf42519d`.

The active simulator WebContent process climbed from 1,478 MiB RSS just before upload to a sampled 1,613 MiB during upload. It reached 2,031 MiB during the subsequent guest SHA-256 read. The guest write took about half a second and yielded two RSS samples, both below the approximately 1,888 MiB preceding baseline. A `vmmap` snapshot after the write reported a rounded 1.1 GiB physical footprint and 1.2 GiB process-lifetime peak. These measurements include the page and VM in the simulator WebContent process. The host Worker’s heap and the physical iPhone’s footprint remain unmeasured.

The second-run log is `/tmp/dsh-iphone-simulator-measured.log`. The sample series is `/tmp/dsh-iphone-simulator-rss-measured.jsonl`. The temporary harness is in `/tmp/dsh-iphone.1zD3IbG3`.

## Key decisions

- Use the application’s composer to exercise the attachment path. The staged fixture avoids allocating the entire input as a JavaScript buffer before the upload.
- Report process RSS and the `vmmap` snapshot separately from Chrome’s earlier Worker-only heap measurements.

## Open tasks for the next agent

- Repeat the integrated transfer tests and record Activity Monitor footprint on the physical iPhone when it can reach the test build.

## Blockers

The physical device’s WebDriver connection worked over USB. The phone could not load the private development origin on the isolated Wi-Fi network.

## Suggested next step

Run the same fixtures on the physical iPhone once the build is available on an origin it can reach.
