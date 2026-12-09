# Handoff — 191500 · claude · built-tailscale-cli

Guest `tailscale` command for the sandbox, backed by the browser's shared node (Option A from the
design discussion). No new Tailscale node, no new identity, no `tailscaled` in the guest.

## How it works

`tailscale` is a `HostCommand` (`kwcmd` over vsock), like `ffmpeg` and `office`: unkernel links
`/run/kw/bin/tailscale` to `kwbox` for every registered command, so the guest runs it like a normal
program, while the handler runs in `dsh-host` and talks to the Dedicated Tailscale Worker through the
existing `TailscaleWorkerClient` (`setVmTailscaleClient` already shares that node with the VM).

Implementation: [src/worker/vm/tailscale-command.ts](../../../src/worker/vm/tailscale-command.ts),
registered in `bootOnce`'s `commands` table. The handler reads its client through a getter, so it
works whether Tailscale was attached before or after the VM booted.

## Commands

| Command | Behavior |
| --- | --- |
| `tailscale status [--json]` | Self address, host name, state, and every peer with `online`/`offline` and exit-node status; `--json` prints the raw status plus netmap. |
| `tailscale ip [-4|-6] [name]` | Self address, or a MagicDNS/peer resolution through `netLookup`. |
| `tailscale nc <host> <port>` | TCP through the node: stdin is forwarded, socket data goes to stdout, `SIGINT`/kill destroys the stream. |
| `tailscale version` | States that the node runs as WebAssembly outside the sandbox. |
| `tailscale help` | Usage. |

## Unsupported commands

Reconfiguring commands (`up`, `down`, `login`, `logout`, `set`) print where the setting actually
lives and exit 2:

```
tailscale up: this changes the browser's shared Tailscale node, so it is not available in the sandbox.
connecting is managed by Settings → Network → Tailscale.
Run `tailscale status` to see the current node.
```

`ssh` points at Settings → Remote hosts (and notes `ssh` itself works in the guest). `file`, `serve`,
`funnel`, `cert` say the browser node does not implement them. Unknown names print the usage and exit
2. With no node attached or no netmap, `status`/`ip` print a "not connected — Settings → Network →
Tailscale" hint and exit 1.

## Why not more

- `ping` is absent: the browser node exposes TCP/UDP dialing, not the disco/ICMP probe `tailscale
  ping` uses. `nc` is the honest equivalent; the rejection list does not pretend otherwise.
- No `tailscale ssh`: the Remote SSH Worker already owns SSH sessions.
- Nothing here changes node state, so the multi-tab ownership lock stays with Settings.

## Verification

- `npm run typecheck` — clean.
- `npm run test:unit` — 21 files, 85 tests. `tests/unit/tailscale-command.test.ts` covers status and
  JSON output, not-connected hints, `ip` family filtering and name resolution, the per-command
  prompts, usage, and `nc` stdin/stdout piping.
- `npm run build` — complete.
