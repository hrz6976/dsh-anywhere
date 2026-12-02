# Debian guest migration

## Inherited context

Read [the prior handoff](220537-claude-planned-debian-switch.md) and checked its repository references against `f7f8955`. The user authorized Debian as the only guest and asked to migrate the demo first. The prototype used the pinned upstream image. The shipped app uses a custom Debian core and keeps the existing full-image download and offline storage flow.

## Stock-image verification

The pinned unkernel release ships Debian 13.7 for ARM64. The stock `debian.erofs` is 77,791,232 bytes, and the downloaded SHA-256 matched `3287d779063081d036e1e616ef0b41c601736ad46ad778ad048644a26eaa7450`. The 57 MB figure in the upstream README differs from the release artifact. [Pinned unkernel release](https://github.com/pithings/unkernel/releases/tag/v0.3.0-261130-3ef745b)

A temporary app copy booted the stock Debian image with the same stripped kernel from a separate loopback origin supporting byte ranges and CORS. The probe used fresh browser profiles or origins and timed a first `vmExec` after onboarding, then a second boot after `vmStop`. These are individual observations on loopback. The payload column counts distro-image bytes sent through the first successful command.

| Client | Guest | First command | Warm boot | Initial image payload | Guest memory in use at first command |
| --- | --- | ---: | ---: | ---: | ---: |
| Chrome 158 | Packaged Alpine | 1.06 s | 1.41 s | 12.7 MiB | 21.3 MiB |
| Chrome 158 | Stock Debian, ranged | 0.94 s | 0.67 s | 6.5 MiB | 24.6 MiB |
| iPhone 17 simulator, Safari 27.2 | Packaged Alpine | 1.46 s | 1.52 s | 12.7 MiB | 15.3 MiB |
| iPhone 17 simulator, Safari 27.2 | Stock Debian, ranged | 0.90 s | 0.77 s | 6.5 MiB | 18.4 MiB |

The Debian server sent seven ranges and zero full responses by the first command. Cumulative Debian image traffic reached 27.5 MiB in Chrome and 26.5 MiB on the simulator by warm boot. The sampled simulator Safari WebContent peaks around the first and warm commands were approximately 1.12 GiB on Alpine and 1.32 GiB on Debian. These are whole-process observations that include app and Worker memory. A sample workspace file survived VM restart and `onnx-run --help` executed on both guests.

The local Wisp relay initially rejected Debian mirror connections. The machine's system DNS returned synthetic addresses in `198.18.0.0/15` for the mirror and public PyPI hosts, which the relay correctly filters. A disposable relay using public DNS for those hosts installed ARM64 `hello` and `python3-venv` through Wisp, then installed and imported `orjson==3.11.4` from the `cp313` manylinux ARM64 wheel in a virtual environment. These were representative packages. The user did not supply the original failing package names.

## Repository findings

- The old asset download used complete Blobs and a persistent Cache Storage entry. The service worker's EROFS range handling applies to same-origin requests. A future remote lazy-range mode needs explicit offline behavior for cross-origin URLs.
- `core` was already the manifest key. Filenames, UI progress, release packaging, and test expectations had Alpine names.
- The runtime sandbox test already required working `bwrap`. Its reference to stock Alpine came from an outdated comment. Alpine paths in the legacy relay tests exercise intentionally removed routes.
- `f7f8955` retains OPFS file handles through the access-handle promise. Its GitHub CI run had a repeatable Chrome timeout waiting for the composer on offline reload of a cross-origin R2 build, plus a flaky same-origin offline reload. Both predate this migration. [Baseline CI job](https://github.com/hrz6976/dsh-browser/actions/runs/46897720673/job/143519352724)
- unkernel keeps the guest root overlay per distro. The shared `/workspaces` and `/root/.dsh` directories are mounted independently and retain their data across the switch. Guest-local Alpine files and packages remain in the Alpine overlay.

## Migration and verification

- Replaced the Alpine core with a Debian 13.7 ARM64 core containing the existing CLI tools and HTTPS APT sources. The packaged image is 103,714,816 bytes (98.9 MiB). The app keeps the full-image cache and uses the content-addressed `guest-core` asset throughout the build, worker, and CI flow.
- Rebuilt the on-demand Python 3.13, scientific and Office wheels, and Poppler archives for Debian. The builder installs Debian's native packages with non-interactive APT and installs Python wheels without source builds. It exports a plain tool tar for the existing packer.
- Verified the prebuild checksums, TypeScript, local and CDN-configured builds, CI asset relinking, all 29 unit tests, and all six Cloudflare tests. The unit suite exercised on-demand Python and Poppler extraction, Office fonts, and the ONNX Python bridge.
- Chrome and WebKit passed the Debian boot, reload persistence, shared-mount, subprocess/PTY, and sandbox coverage. Safari 27.2 on the iPhone 17 simulator passed the packaged boot and created a Python 3.13 virtual environment with pip. The Chrome workspace test passed local wheel installation with both symlink-based and copied virtual environments.

## Follow-ups

The demo downloads and caches the full core. Cold boot and peak process memory of the complete packaged build should be measured on physical iPhones before changing the download strategy. The ranged stock result above is a loopback probe. The pre-existing offline-reload failures were observed on `f7f8955`. `main` advanced to `cf69e13` with a separate OPFS lock fix while this work was underway.
