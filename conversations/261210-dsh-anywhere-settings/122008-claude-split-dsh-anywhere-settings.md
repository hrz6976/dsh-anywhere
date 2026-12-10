# Handoff — 122008 · claude · split-dsh-anywhere-settings

Request: "Diagnose the UX issues in the settings panel. Separate everything specific to DSH Anywhere
to its own tab; the network settings feel confusing and the user will have no idea how the egress
works. Fix, test, write handoff, commit and push."

Read [AGENTS.md](../../AGENTS.md) first. Prior context:
[195500-claude-simplified-network-settings.md](../261209-tailscale-network-remote/195500-claude-simplified-network-settings.md),
[092031-gemini-integrated-easytier-backend.md](../261209-tailscale-network-remote/092031-gemini-integrated-easytier-backend.md),
and commit `1a53cb6` (Tailscale VM egress falls back to Wisp without an Exit Node).

## Diagnosis

1. **DSH Anywhere features were mixed into upstream's General page.** Remote hosts, Linux sandbox,
   and Network were `settings.general.group` entries, and the upload/export/clear rows were injected
   into General → Data. Users could not tell what belongs to this browser build and what belongs to
   DeepSeek Harness.
2. **One selector meant two things.** "Network backend" [Wisp | Tailscale | EasyTier] looked like
   "which network am I on". It actually chose only where *public* traffic leaves. Both mesh nodes
   are independent: each one, once connected, is an overlay for its own addresses no matter what is
   selected. But their connect controls only appeared behind their segment. So connecting Tailscale
   meant switching the egress first, and the Remote hosts "Tailnet peers" quick-add depended on a
   panel that was hidden.
3. **The Wisp server setting disappeared while Wisp was still in use.** Selecting Tailscale or
   EasyTier hid the Wisp row. Wisp still carries public traffic whenever there is no Exit Node, and
   under EasyTier it carries all of the browser's CORS-blocked requests.
4. **The UI never said where traffic goes.** The facts were scattered across fragments such as
   "tailnet via DERP; public via browser/Wisp", a Tailscale summary saying "public traffic stays on
   Wisp", and an EasyTier description in parentheses. The rule "direct first; blocked requests and
   sandbox traffic use the egress" was never stated.
5. **The two meshes followed different fallback rules.** Tailscale without an Exit Node fell back to
   Wisp. EasyTier sent all VM public traffic into the mesh, where it fails without an exit node, and
   when disconnected it was hard-`unreachable`. No single sentence could explain both.
6. Smaller issues:
   - "当前后端 / Active backend" reused the word "backend" for a different concept.
   - In Local Mode that row was always the same text and had no action.
   - The plugin's `HostPreferencesStatus` lacked `sandbox`. This was a type error that only stays
     hidden because the root `tsc` does not cover the plugin.

## Changes

### Settings → DSH Anywhere (new tab)

The plugin registers its own `settings.section` (`id: 'dsh-anywhere'`, order 5: after General and
before Models) with a globe icon through `settings.section.icon`. It needs no upstream patch. The
page component (`DshAnywhereSection`) copies the General page's layout: an h2 title, h3 group titles,
and card styles inlined from `GeneralSection.module.css`. Each group is a `<section aria-labelledby>`
so `getByRole('region', { name })` keeps working.

```
DSH Anywhere
  远程主机 / Remote hosts         active host row (Remote Mode only), saved hosts, tailnet peers
  Linux 沙箱 / Linux sandbox      on/off switch                                    (local only)
  公网出口 / Internet egress                                                       (local only)
    出口 / Exit through   [Wisp 代理 | Tailscale | EasyTier]
       rule:  direct when the browser can; sandbox + blocked requests use this exit
       live:  "当前经 Wisp 代理（默认节点）。" / "Tailscale 未连接，当前仍经 Wisp 代理…" / …
    Exit Node             (only when Tailscale is selected) picker, or what to do to get one
    Wisp 代理服务器        默认 | 本地 | 自定义 — always visible, described as the fallback
  组网 / Private networks
    Tailscale             connect / sign in / log out, always visible
    EasyTier              connect form / disconnect, always visible                (local only)
  数据 / Data             upload workspace, export workspace, browser data         (local only)
```

- General no longer contains anything from this plugin. The `settings.general.group` and
  `settings.general.group.data.item` registrations are gone.
- Tailscale and EasyTier status are each subscribed once, in the page component, and passed down
  through `useTailscaleStatus` / `useEasyTierStatus`. Previously Remote hosts and the Tailscale panel
  each subscribed separately.
- The page loads preferences once and shares them between the sandbox row and the egress rows.
- `egressRoute()` in the plugin produces the live route text. It is a UI mirror of the host's rule
  (next section). Keep the two in sync.
- The Tailscale Exit Node picker moved out of the Tailscale connection row into Internet egress,
  because it only matters when Tailscale is the egress. The EasyTier exit node stays in the
  EasyTier connect form, because the node reads it at start. Its placeholder now says it is used
  when EasyTier is the egress.
- Remote Mode shows Remote hosts and Private networks → Tailscale only, the same scope as before.

### One egress rule (host)

[src/worker/vm/unkernel-worker.ts](../../src/worker/vm/unkernel-worker.ts) `egress()`: public
traffic uses the selected mesh's exit node when that mesh is connected and has one; otherwise
it uses Wisp. This applies to Tailscale (unchanged) and now also to EasyTier: `running` and a
non-empty `config.exitNodes` are required, otherwise traffic goes to Wisp. Mesh peers are still
reached through the overlays whatever the selection. This replaces the EasyTier "no silent fallback" decision from 092031. The fallback
is now not silent at all: the egress row says so in words.

The browser's own fetches were already correct and are unchanged: `tailscale-fetch.ts` uses the
Exit Node only when Tailscale is selected, Running, and has one, and EasyTier never carries page
fetches.

### Copy pointing at Settings

User-facing errors and the sandbox `tailscale` command now name the real location:
`Settings → DSH Anywhere → Private networks | Internet egress | Linux sandbox | Remote hosts`
(`tailscale-command.ts`, `tailscale-net.ts`, `tailscale-fetch.ts`, `easytier-net.ts`,
`easytier/worker.ts`, `remote/worker.ts`, `boot.ts`, `unkernel-worker.ts`). `tailscale set` now
points at Internet egress, since that is where the Exit Node lives.

## Verification

- `npm run typecheck` passes.
- `npm run test:unit` passes: 22 files, 93 tests.
- `npm run build` passes.
- Plugin typecheck. The root `tsc` does not cover the plugin, so I ran `tsc` against an ad-hoc
  tsconfig that maps `@deepseek-ai/dsh-client-ui-primitives/client` to its source and stubs
  `cordis`. It reports no errors in `client.tsx`. On the previous commit it flags the two
  `sandbox` errors described in Diagnosis.
- Playwright, Chrome: `tests/tailscale-remote.spec.ts` (4/4) and `tests/e2e.spec.ts` `settings`
  and `wispAutoFallback` all pass. `wispAutoFallback` passing is notable: 171726 recorded it as a
  pre-existing failure.
- Playwright, WebKit: `tests/e2e.spec.ts` `settings` passes.
- The rewritten Settings test checks:
  - General no longer shows any DSH Anywhere group.
  - The live route text for Wisp, EasyTier offline, and Tailscale offline.
  - The Wisp server row stays visible under every egress.
  - Both mesh connect buttons are always present.
  - The Exit Node row appears only for Tailscale.
  - The sandbox switch persists.
- Screenshots of the tab in Chrome (1280×1400) were checked by eye for layout and spacing.

Not verified against live networks: Tailscale with a real Exit Node, and EasyTier with a real
exit node. Those route texts are covered only by reading `egressRoute()` against `egress()`.

## Open items for the next agent

- The Add/Edit remote host modal is still English-only with hard-coded placeholders. Localize it
  through `T` if it is touched again.
- The route warning uses `--dsw-alias-state-warning-primary` with a fallback to the secondary label
  color. In the current theme the fallback is what shows, so the fallback lines are not visually
  distinct. If upstream has a warning token, use it. Otherwise leave it: the wording carries the
  meaning.
- If EasyTier ever gains a live exit-node change (no restart), move its exit node field into
  Internet egress next to the Tailscale picker so the two are symmetric.

## Working tree — not mine, left unstaged

`patches/deepseek-harness.patch`, `scripts/pack-dist.ts`, the `DSH_DIRECTORY_PICKER_DEFAULT_PATH`
hunk in `src/worker/main.ts`, `vendor/deepseek-harness`, `vendor/dsh-libreoffice-kit`,
`conversations/261202-host-owned-filesystem/*`, and
`conversations/261209-tailscale-network-remote/202000-claude-planned-easytier-backend.md`.
