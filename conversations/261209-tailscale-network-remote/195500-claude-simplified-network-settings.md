# Handoff — 195500 · claude · simplified-network-settings

Rework of Settings → Network after review of the screenshot: the backend selector and the separate
"Tailscale 网络" card said the same thing twice, and the Remote Hosts description explained a feature
the rows already show.

## New structure

```
网络
  Network backend   [Wisp] [Tailscale] [EasyTier]   ← one control, one description
  ─────────────────────────────────────────────
  <the selected backend's panel>
    Wisp       → 代理服务器 默认/本地/自定义
    Tailscale  → connection state, connect/sign-in/log-out, Exit Node
```

- The Tailscale card is no longer always present. Selecting `Tailscale` reveals it; selecting
  `Wisp` shows only the proxy panel. EasyTier stays disabled.
- The Exit Node picker moved into the Tailscale row (same card, next to Log out) instead of a third
  row of its own.
- Remote Mode (no local `dsh-host`) shows only the Tailscale panel, since the egress preference
  belongs to the local host.

## Copy

- `公网出口` → `网络后端` / `Public egress` → `Network backend`, since the choice now also covers the
  tailnet connection.
- Backend descriptions are one line each; the not-connected Tailscale state says public traffic
  falls back to Wisp.
- `savedHostsDesc` lost the sentence about skipping the Linux VM; the Sandbox switch owns that fact.

## Behavior kept

- Switching backends still only writes the preference; the host switches VM egress in place.
- A Tailscale node that is already running stays connected when Wisp is selected (remote SSH
  sessions keep working); its controls are simply behind the Tailscale segment.
- The unsupported-browser modal, sandbox switch, and Wisp URL validation are unchanged.

## Verification

- `npm run typecheck`, `npm run test:unit` (21 files, 85 tests), `npm run build` — green.
- `npx playwright test tests/tailscale-remote.spec.ts -g "toggles Settings"` — passes (tab names,
  EasyTier disabled, preference persistence, sandbox switch).
