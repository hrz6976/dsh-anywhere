# Handoff — 180500 · claude · optional-sandbox (Phase 2)

Phase 2 of [121000-claude-planned-configurable-network](121000-claude-planned-configurable-network.md):
the Linux VM is now optional, so dsh-browser works as a plain chat/workspace UI without one — the
`dsh-go` convention.

## What changed

### Preference

`HostPreferences` gains `sandbox: boolean` (default `true`), persisted next to the network settings:

```ts
interface HostPreferences { networkBackend: …; wispUrl: string | null; sandbox: boolean }
```

Only an explicit `false` in the stored file disables it; a missing or malformed value keeps the
sandbox on, so an interrupted write cannot silently turn the VM off. `saveHostPreferences` reports
`sandboxChanged` alongside the network flags.

### VM gates

- `preloadVmAssets` is a no-op while the sandbox is off, so no kernel/rootfs bandwidth is spent and
  the Settings UI shows no stalled progress.
- `getLinuxVm` throws `SandboxDisabledError` (`code: 'DSH_SANDBOX_DISABLED'`) with copy that names
  the fix: "The Linux sandbox is off. Turn it on in Settings → Sandbox to use Bash, Python, and the
  terminal." Tool calls fail per tool with that message instead of hanging or half-working.
- `getVmStatus` reports `sandboxEnabled`, so the UI can distinguish "off" from "not started yet" and
  from "this browser cannot run it".

### Host control

`setPreferences` reacts to `sandboxChanged`:

- turning it off stops a running VM (`stopLinuxVm`) and releases its OPFS lock;
- turning it on warms the asset preload immediately (`warmVmAssets`), so the first shell command does
  not pay for the download.

`startHost` uses the same `warmVmAssets` helper, which now self-gates.

### Settings → Sandbox

A new group (`order: 44`, Local Mode only) with a `Switch` labeled "Enable Linux sandbox". The
description follows the state:

- off — "Chat and workspace files keep working; Bash, Python, ffmpeg, and the terminal need the
  sandbox."
- on, unsupported browser — the JSPI problems, inline;
- on, running — uptime-free "Running, started in N s.";
- on, not running — "Starts on first use, about 20–40 seconds."

`UnsupportedBrowserModal` no longer fires when the sandbox is off: a user who deliberately runs
without it should not be told their browser is deficient.

## Verification

- `npm run typecheck` — clean.
- `npm run test:unit` — 20 files, 77 tests passing; `preferences.test.ts` now covers the sandbox
  default, persistence, the change flag, and rejecting non-boolean stored values.
- `npm run build` — complete (`dist` regenerated).

## Notes

- The gate lives in `getLinuxVm`, not in each tool, so Bash, Python, ffmpeg, the terminal, and
  package installs all get the same error from one place.
- Remote Mode never registers the group: it has no local VM, and its preferences API is absent.
- No backward-compatibility path for old preference files is needed beyond the legacy
  `network.json` migration from Phase 1; the new field defaults when absent.
