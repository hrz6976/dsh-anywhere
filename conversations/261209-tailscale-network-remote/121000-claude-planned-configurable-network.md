# Handoff — 121000 · claude · planned-configurable-network

## Goal

Make the network backend a first-class user choice and make the Linux sandbox optional.

1. **Network backend** — the user picks the public egress in Settings: `wisp` (default), `tailscale`
   (Exit Node), or `easytier` (shown, not implemented yet). Tailnet and other private addresses keep
   routing over their own overlay regardless of the chosen egress.
2. **Optional sandbox** — dsh-browser must work as a plain chatbot / workspace UI with no Linux VM,
   matching the `dsh-go` convention where the sandbox is optional. Remote Mode already skips the local
   host and VM; this adds the missing Local Mode case.

Both settings live in one host preferences file so a future backend (EasyTier) and future runtime
switches do not each invent their own storage.

## Model

### Host preferences

Persisted in the host OPFS at `/root/.dsh/dsh-browser.json` (replacing `/root/.dsh/network.json`;
the legacy file is migrated once and removed):

```ts
interface HostPreferences {
  readonly networkBackend: NetworkBackendKind // 'wisp' | 'tailscale' | 'easytier'
  readonly wispUrl: string | null             // custom Wisp endpoint, null = built-in relay
  readonly sandbox: boolean                   // phase 2
}
```

`setPreferences` rejects `easytier` today with "EasyTier is not available yet"; the UI renders the
segment disabled so it cannot be selected. The type includes it so the wire contract does not change
when EasyTier lands.

The page sees the preferences through the existing control port:
`getPreferences()` / `setPreferences(patch)` → `HostPreferencesStatus` (preferences plus the
effective/default Wisp URL). In Remote Mode there is no `dsh-host`, so the API is absent and the
egress rows are hidden, exactly like the current Wisp row.

### Egress semantics

| Backend | Host `fetch` public traffic | VM public traffic | Tailnet / private |
| --- | --- | --- | --- |
| `wisp` | direct-first, Wisp fallback (unchanged) | Wisp | overlay |
| `tailscale` | direct-first, Tailscale Exit Node fallback; Wisp is **not** used | Tailscale Exit Node | overlay |
| `easytier` | unavailable | unavailable | — |

Selecting `tailscale` without a connected node or without an Exit Node is allowed but the backend
degrades to Wisp for public traffic, with a Settings hint saying an Exit Node is required. This keeps
a half-configured node from breaking chat traffic.

The old `routeBrowserFetchThroughExitNode` flag becomes redundant: the backend choice *is* the opt-in.
Remove the flag from the protocol, worker, client, tests and UI rather than keeping both.

### VM routing

`routedBackend` loses the `isEgress` overlay concept. Public traffic goes to a single, runtime-
selectable `egress`; an overlay only owns its names and addresses:

```ts
routedBackend({ egress: () => NetBackend, overlays })
```

`unkernel-worker` keeps the current backend in memory and switches egress on a
`dsh-net-backend` message, so changing the setting never restarts the VM.

Overlay name ownership is tightened to the actual netmap (`*.ts.net`, peer `name` / `hostName`,
CGNAT and ULA addresses) instead of "any single-label name", which previously captured names like
`localhost` and sent them to a disconnected Tailscale.

### Sandbox

`sandbox: false` means the VM is never preloaded or booted. `getLinuxVm()` throws a coded, actionable
error ("Linux sandbox is off — enable it in Settings → Sandbox"), so bash/Python/ffmpeg tools fail
per tool instead of hanging or half-working. Toggling off stops a running VM; toggling on warms the
asset preload. `vmStatus` reports `sandboxEnabled` so the UI can explain the state.

## UX

**Settings → Network** becomes one backend row plus the existing Tailscale connection row:

- Backend: `Wisp` / `Tailscale` / `EasyTier` segmented control.
  - Wisp selected: the existing default / local / custom panel.
  - Tailscale selected: a one-line hint — "Public traffic uses the Exit Node below. Tailnet
    addresses always route over Tailscale." — and the Exit Node picker moves into the Tailscale row.
  - EasyTier: segment disabled, title "Not available yet".
- Tailscale row: connection status, sign in / connect / log out, Exit Node picker (always visible when
  running). The "also route browser fetches" checkbox is deleted.

**Settings → Sandbox** (new group, hidden in Remote Mode):

- Switch: "Linux sandbox". Description shows state: running and boot time, not started, browser
  unsupported (with the JSPI problems), or off.
- When off: "Chat and workspace files work. Bash, Python, ffmpeg and the terminal need the sandbox."
- The existing unsupported-browser modal does not fire when the sandbox is off.

## Phases and commits

Each phase is one commit with `npm run typecheck`, `npm run test:unit` (and `npm run build` before the
final phase) green, and its own handoff note.

1. **Preferences + configurable egress.** Address predicates move to `src/worker/net/address.ts`;
   `routedBackend` drops `isEgress`; preferences replace `network.json`; control API and Settings
   selector; VM egress switch message; EasyTier segment disabled. Unit tests for preferences and the
   updated routing/fetch tests.
2. **Optional sandbox.** `sandbox` preference, preload/boot gating, `vmStatus.sandboxEnabled`,
   Settings → Sandbox row, modal guard. Unit tests for the preference and gate.

## Out of scope

- An EasyTier worker. The contract (`NetworkBackendKind`) and the disabled segment reserve the place;
  the implementation is a later phase mirroring `tailscale-worker`.
- Per-host transport defaults. Remote hosts keep their explicit `transport` field.

## Verification

- `npm run typecheck`
- `npm run test:unit`
- `npm run build` (phase 2)
- Manual: Settings → Network switches Wisp ⇄ Tailscale and chat keeps working; VM traffic follows the
  backend without a VM restart; Settings → Sandbox off stops the VM and tool calls report the reason.
