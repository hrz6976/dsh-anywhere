# Terminal prompt and whale banner

## Request

The terminal prompt read `unkernel:/workspaces/default#`. The user asked to drop the `unkernel:` prefix, which is the kernel's default hostname. They also wanted a compact retro-RPG pixel whale with core system info when a terminal opens.

## Changes

All changes are in `src/worker/vm/boot.ts`.

The guest init script now writes `/etc/bash/dsh.sh` on every boot. Alpine's `/etc/bash/bashrc` sources `/etc/bash/*.sh` for interactive shells, and the terminal runs `bash -i`.

- **Prompt:** `PS1='\w\$ '`, so the terminal shows `/workspaces/default# `.
- **Banner:** printed only by a terminal's top-level shell (`SHLVL=1`), so nested `bash` and agent commands never see it. The whale sits to the left of four info lines:
  - `Alpine Linux v3.24`
  - `Linux 7.3.4+ aarch64`
  - `Memory <used> / <total>`, from `/proc/meminfo` (MemTotal minus MemAvailable)
  - `Disk <used> / <total>`, from `df /workspaces`
- **Whale art:** an 18×8 pixel grid (`WHALE`) with five 24-bit colors that match the reference image. `halfBlockLines` renders two pixel rows per terminal line as half blocks, so the banner is four lines tall.
- **Disk figure:** the guest's disk-size query on `/workspaces` (statfs in `vfs-9p.ts`) is answered from `navigator.storage.estimate()`. The result is the whole origin's usage and quota: workspaces, `~/.dsh`, the OPFS-backed ext4 Linux disk, and Cache Storage. A 100 MB write to `/root` raised it by about 107 MB.
  - Chrome reports quota as usage plus remaining headroom, so the total moves with usage.
  - The ext4 Linux disk still has its own 3.9 GiB cap, visible with `df /`.

## Why not the image build

`scripts/build-alpine-erofs.ts` is an input to the prebuild recipe hash. Editing it would invalidate every prebuild (core, Python and Office packs) and force a full `prebuilds:update` and re-upload. The boot-time write is idempotent, and the root overlay already keeps it on `/data`.

## Verification

- `npm run typecheck` and `npm run build` pass.
- In the booted guest, `bash -ic` printed the four info lines and `PS1=\w\$`. Replaying that output through xterm.js 6 rendered the whale correctly on light and dark themes.
- Earlier versions were checked in the real app terminal through the Chrome `terminal` e2e test. At the user's request, no test asserts on the banner.

## Open issue

- The Chrome `terminal` e2e test times out waiting for the "新建终端 在会话工作区运行命令" button in about half of runs, mostly right after a rebuild. `gitTerminal` uses the same steps and also depends on that button. This is unrelated to the banner and was not investigated.
