# Handoff — 123500 · claude · built-configurable-network (Phase 1)

Phase 1 of [121000-claude-planned-configurable-network](121000-claude-planned-configurable-network.md):
the public egress is now a user preference instead of a hard-coded Wisp route. Phase 2 (optional
sandbox) is not in this commit.

## What changed

### Host preferences replace `network.json`

`src/worker/preferences.ts` owns `/root/.dsh/dsh-browser.json`:

```ts
interface HostPreferences { networkBackend: 'wisp' | 'tailscale' | 'easytier'; wispUrl: string | null }
```

- The legacy `/root/.dsh/network.json` is read once, written forward, and unlinked.
- Unknown backends and invalid URLs in the stored file fall back to `wisp` / built-in relay rather
  than throwing at boot.
- `saveHostPreferences` rejects `easytier` ("EasyTier is not available yet.") and invalid Wisp URLs,
  and reports which fields actually changed so the host only re-wires what it must.
- `getEffectiveWispUrl()` replaces the old `wisp-fetch` config state; the built-in relay is the
  default and stays resolved against `self.location.origin`.

The page API is `getPreferences()` / `setPreferences(patch)` on the existing control port
(`src/page/control.ts`). Remote Mode has no `dsh-host`, so the API is absent and the network rows
stay hidden, as before.

### Runtime egress switching

- `routedBackend` no longer has an `isEgress` overlay. One egress getter plus overlays that own only
  their names and addresses: `routedBackend({ egress: () => NetBackend, overlays })`.
- `unkernel-worker` keeps `egressKind` in memory and switches on a `dsh-net-backend` message, so the
  setting takes effect for VM traffic without restarting the VM. `boot.ts` sends the current value
  after creating the worker and exposes `setVmNetworkBackend()` to the host.
- When the backend is `tailscale` but the tailscale worker is not running, VM egress is
  `unreachableBackend('Tailscale is not connected (Settings → Network)')` — an actionable error beats
  a silent Wisp route the user did not pick.
- Synthetic Wisp addresses (`198.18.0.0/15`) always follow the *current* egress. After a switch they
  reach the new backend; in-flight VM connections on stale routes fail and the guest re-resolves.
  This is deliberate: preserving stale Wisp routes after the user chose Tailscale would leak traffic
  back to the proxy.

### Address predicates

`src/worker/net/address.ts` now holds `isLoopbackHost`, `isTailscaleIp`, `isTailnetHost`, `isIpLiteral`
and `formatHostPort`, shared by `routed-backend`, `tailscale-fetch` and the VM worker. Overlay name
ownership is the netmap (`*.ts.net`, peer `name`/`hostName`, CGNAT/ULA), so single-label names like
`localhost` no longer get captured by a disconnected Tailscale.

### `routeBrowserFetchThroughExitNode` removed

The backend choice *is* the opt-in. The flag is gone from `TailscaleStatus.config`, the worker's
`setPrefs`, `bootstrap.ts`, the Settings checkbox, and every test. `tailscale-fetch` now asks
`getBackend()`:

```ts
exitNodeFetchAvailable(status, backend) = backend === 'tailscale' && Running && exitNodeId
```

### Settings → Network

`plugins/browser-workspace/src/client.tsx` gained a backend segmented control (Wisp / Tailscale /
EasyTier-disabled-with-title). Wisp shows the existing relay panel driven by preferences; Tailscale
shows its connection row plus the Exit Node picker, and hints `tsExitRequired` when an Exit Node is
needed but not selected. Copy is localized (zh/en).

## Verification

- `npm run typecheck` — clean.
- `npm run test:unit` — 20 files, 75 tests passing. New `tests/unit/preferences.test.ts` covers
  defaults, legacy migration, persistence, change flags, EasyTier rejection, and invalid stored
  values; `routed-backend` and `tailscale-fetch` tests cover runtime egress switching and the
  netmap-based name ownership.

## Notes / follow-ups

- Phase 2 adds `sandbox` to the same file; `HostPreferences` is intentionally a flat object so the
  patch shape stays `Partial<HostPreferences>`.
- EasyTier is a reserved slot only: no worker, no egress. The disabled segment and the server-side
  rejection keep the wire contract stable for when it lands.
