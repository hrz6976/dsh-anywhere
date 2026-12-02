# Handoff note · 220537 · Claude · Debian guest

## Inherited context

The user reported that Alpine lacks many packages on musl aarch64 and asked to switch the Linux guest to Debian. They have not yet said whether the gaps are `apk` packages, PyPI wheels, or both. This note records the investigation and a proposed plan. No Debian code exists yet.

unkernel emulates unmodified aarch64 Linux user programs. Its README documents Debian 13 as a supported distro: `fetchDistro("debian")` or `--distro debian`, about 57 MB, booting the same way as Alpine, with apt. Running Ubuntu 26.10 under systemd is also documented. The VM does not need changes for Debian; the Alpine assumptions are in this repository.

Debian uses glibc, so ordinary aarch64 `.deb` packages and manylinux PyPI wheels install directly. Many projects publish few or no `musllinux_aarch64` wheels, so on Alpine `pip install` often builds from source or fails. That is the main expected benefit.

## Work done this session

- No Debian code. The work was investigation and planning only.
- Related commits on `main`, all pushed:
  - `2b4b594`: ONNX Runtime Web adapter (`onnx-run` and the Python `onnxruntime` shim). It runs in a browser Worker and does not depend on the distro. Its Python shim installs to `/run/dsh-tools/site` and relies on NumPy from the guest Python.
  - `f7f8955`: fix for the Chrome E2E hang. The OPFS file layer now keeps `FileSystemFileHandle`s alive until `createSyncAccessHandle()` settles. The CI result for this commit was not observed: `gh` is not installed and the unauthenticated GitHub API limit was exhausted.

## Current state

Alpine assumptions, by area:

| Area | Location | Alpine dependency |
| --- | --- | --- |
| Base image build | `scripts/build-alpine-erofs.ts` (~1,000 lines) | `ensureStockAlpineErofs()` downloads unkernel's `alpine.erofs` release asset (pinned SHA-256, line ~987). `ensureLayeredAlpineErofs()` boots the image in the VM and runs `apk add` for the core layer (`bash`, `ca-certificates`, `curl`, `git`, `jq`, `ripgrep`, `bubblewrap`, `unzip`, `zip`) and the Python layer. The mkfs.erofs toolchain (Zig), the `KWDISTRO` header and the layering are not specific to Alpine. |
| Tool packages | `scripts/pack-python.ts`, `prebuilds/index.json` | `python` (21 MB), `python-packages` (51 MB) and `poppler-utils` (1.6 MB) are extracted from the Alpine delta layer. They are musl binaries, e.g. `_sysconfigdata__linux_aarch64-linux-musl.py`. `fonts` (52 MB) is architecture-independent. |
| Prebuild orchestration | `scripts/guest-prebuilds.ts` | Output name `alpine-core.erofs`; CI runs `npm run prebuilds:check` against `prebuilds/SHA256SUMS` and a hash of the recipe inputs. |
| Tool launchers | `src/worker/vm/package-install.ts` | Generated scripts run `/run/dsh-tools/$pkg/usr/bin/$cmd` with `PYTHONHOME=/usr` and `PYTHONPATH=/run/dsh-tools/site`. The relocatable layout must be kept or replaced for Debian builds. |
| Boot | `src/worker/vm/boot.ts:93-119, 163-311` | Writes `/etc/bash/dsh.sh` (Alpine's bashrc sources `/etc/bash/*.sh`; Debian uses `/etc/bash.bashrc` and `/etc/profile.d`). Downloads the **whole** image as a Blob before boot (`loadVmAsset`), then passes a blob URL as `distro: { kind: 'http' }`. |
| Offline/PWA | `src/sw/sw.ts:134-148`, `scripts/pack-dist.ts:185`, `scripts/link-dist-assets.mjs:19` | The service worker serves byte ranges of a cached `alpine-core.<hash>.erofs` from Cache Storage. The manifest key `core` and file names are Alpine-named. |
| Progress and protocol | `src/page/boot-progress.ts`, `src/shared/protocol.ts:38` | Asset name `'alpine'`. |
| Tests | `tests/vm-boot.spec.ts` (10 references), `tests/vm-runtime.spec.ts:7`, `tests/vm-net.spec.ts:65`, `tests/cloudflare/worker.test.ts:47,127` | They assert file names, CDN fetch counts and stock-Alpine behaviour (e.g. no `bwrap` in stock Alpine). |
| Unaffected | — | LibreOffice, FFmpeg and ONNX Runtime run in browser Workers. OPFS/9p sharing of `/workspaces` and `/root/.dsh`, the Wisp network and the kernel itself do not change. |

## Key decisions

| Decision | Rationale |
| --- | --- |
| Switch fully; remove the Alpine path when done | AGENTS.md: no backward compatibility or fallbacks unless requested. Dual distros would double the image, tool-package and test surface. |
| Roll out in layers; `main` keeps working at each step | AGENTS.md: grow the system in layers and never trade a working product for unfinished complexity. |
| Measure the stock Debian image before building our own | The size, memory and cold-boot costs are unknown in this app, especially on iPhone, where the simulator's WebContent process already reached about 1.5–2 GiB during earlier transfer tests. |

## Open questions for the user

1. **What is missing?** `apk` packages, pip wheels, or both. Collect concrete examples and use them as acceptance checks.
2. **Offline vs. download size.** Today the whole image is downloaded and cached, so the guest boots offline. A Debian core image is estimated at 60–80 MB with our tools. Options:
   - keep full precaching (larger first download), or
   - let unkernel read the image lazily over HTTP range requests from the CDN (fast cold start, but offline only works for pages read before).
   The service worker already serves cached ranges, so a hybrid is possible: boot lazily, then cache the full image in the background.
3. **Python version.** Debian 13 ships Python 3.13; the current Alpine package is 3.14. Decide whether to accept 3.13 or keep a separately built 3.14.

## Open tasks for the next agent

1. **Prototype (additive only).** Boot unkernel's stock Debian release image in the app behind a temporary switch, served from the CDN with range requests. Record:
   - cold boot to first `vmExec`, warm boot, and bytes downloaded before the prompt;
   - guest and page memory on desktop Chrome and on the iPhone 17 simulator. Reuse the harness approach in `/tmp/dsh-iphone.1zD3IbG3` and `/tmp/dsh-onnx-sim.YMOE` if they still exist: a loopback proxy injects a driver script that calls `window.__DSH_BROWSER__.vmExec`;
   - `apt-get install` and `pip install` of the user's failing examples, through the Wisp network.
   Report the numbers before replacing anything.
2. **Debian core image.** Generalize `build-alpine-erofs.ts` into a Debian builder: stock `debian.erofs` from the unkernel release with a pinned SHA-256, `apt-get install --no-install-recommends` for the core tools, and an apt-cache cleanup. Rename `alpine-core` to a neutral name across the manifest, service worker, progress, `pack-dist.ts`, `link-dist-assets.mjs` and tests. Move the bash setup in `boot.ts` to Debian's bashrc layout. Regenerate prebuilds and update `SHA256SUMS`.
3. **Tool packages.** Rebuild `python`, `python-packages` and `poppler-utils` from Debian packages, and confirm the `/run/dsh-tools` relocation still works with glibc. Then check:
   - the ONNX Python shim (`tests/unit/onnx-bridge.test.ts`);
   - `venv` and offline wheel install (`tests/e2e.spec.ts` Python tests);
   - Office fonts.
4. **Remove Alpine.** Delete the Alpine builder code and the stock Alpine pin, update the README's Linux section, and run the full Chrome and WebKit suites (`npm run test`), `npm run test:unit` and `npm run prebuilds:check`.

## Blockers

- The user's answers to the open questions above.
- CI status of `f7f8955` is unverified. Check the latest Actions run (Chrome E2E jobs) before attributing any new failure to the Debian work.

## Suggested next step

Start with task 1 and use a fresh browser profile. If the stock Debian image boots acceptably on the iPhone simulator with lazy range reads, continue with task 2. If memory or cold boot is clearly worse, bring the numbers back to the user before building the custom image.
