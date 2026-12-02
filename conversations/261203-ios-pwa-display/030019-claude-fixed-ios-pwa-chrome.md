# iOS Home Screen PWA display fixes

## Inherited context

The user reported a drop-shadow-like band at the very top of the installed iPhone PWA and asked for a systematic sweep of iOS 27 standalone display issues. The shell ships `viewport-fit=cover` and `apple-mobile-web-app-status-bar-style: default` (from `scripts/pack-dist.ts`). Upstream `deepseek-harness` has no safe-area handling at all.

## Work done this session

- Confirmed the band is WebKit's Liquid Glass "scroll pocket" (iOS 26+), not app CSS. WebKit hides it only when a hit test at top-centre, 4px down, reaches a fixed or sticky box at least 0.9 × viewport wide with a background. The status bar then takes that box's `background-color`; `theme-color` is never read. Reference: https://github.com/rexdotsh/ios-pwa-top-blur (rules cite WebKit `main` de94a1bcf328).
- Added `src/page/app-shell.html`, injected at the start of `<body>` by `pack-dist.ts`:
  - `#status-edge` is a fixed, full-width, 11px strip with z-index max and `pointer-events:none`, clipped to its absent text so it paints nothing. Its `background-color` follows the surface at the top: `bg-base`, the mask colour while any `[aria-modal]` is open (alpha < 0.75, so WebKit blends it over the page), the sidebar fill while the drawer is open, and `bg-layer-2` for phone-width Settings.
  - `html { overscroll-behavior:none; -webkit-tap-highlight-color:transparent }`.
- Upstream patch (`ui-layout/AppFrame.module.css`):
  - The frame takes the vertical safe-area insets as padding, so the drawer and its mask still reach the screen edges.
  - The frame takes the horizontal insets as margins, so the measured frame width stays the width the px column solve divides.
  - The drawer sidebar pads by the vertical insets, the leading seat offsets by the top inset, and the overlay layer insets top and bottom.
- Patch re-saved with `core.abbrev=10`, so the patch diff is only the new hunk.

## Verdict

| Area | Status |
|---|---|
| Top blur band | Fixed in principle (status-edge strip); needs a device check |
| Composer / drawer footer under the home indicator | Fixed (frame + drawer bottom inset) |
| Landscape Dynamic Island overlap | Fixed for the frame; body-portalled overlays still use fixed 12–24px margins |
| Input focus zoom | Already handled upstream (16px floor under `pointer: coarse`) |
| Root rubber-band, grey tap flash | Fixed |
| Soft keyboard caret | Upstream handles it with `visualViewport` + `window.scrollBy`; left alone on purpose (no fixed `#root`) |

## Current state

| Item | State |
|---|---|
| `npm run typecheck` | Pass |
| `npm run build` (after upstream `pnpm run build:artifacts`) | Pass |
| Chrome, iPhone 13 emulation: strip wins the top-centre hit; colour per state (notice modal, onboarding, home, drawer, narrow Settings) | Verified |
| Playwright WebKit locally | Boot fails with OPFS `UnknownError` before the UI loads (not caused by this change) |
| Real iOS 27 device | Not tested |
| Committed | No |

## Key decisions

| Decision | Why |
|---|---|
| Invisible strip instead of a fixed `#root` | A fixed full-viewport root counts as viewport-sized, so WebKit never lets it replace an edge colour it already chose. It would also stop the document scrolling that the composer's keyboard caret logic relies on. |
| Keep `status-bar-style: default` | With `black-translucent` the blur stays whatever the page does. |
| Frame-owned insets (upstream patch) rather than `#root` padding | `#root` padding leaves an undimmed band under the open drawer and its mask. |
| Margins for horizontal insets, padding for vertical | Horizontal padding would break `AppFrame`'s px track and handle math, which uses the frame's border-box width. |

## Open tasks for the next agent

- Test on an iPhone with iOS 27: delete and re-add the Home Screen icon. Check the top band in light and dark, with the drawer open, with a modal open, and with phone-width Settings. Optionally paste rexdotsh's `checker/dist/console-snippet.js` through Web Inspector.
- Check whether the status-bar colour updates live when the strip colour changes (theme switch, drawer toggle). The write-up only shows the page-background fallback failing to update.
- Body-portalled overlays (`Modal`, `Menu`, `TerminalCleanup`, narrow Settings) still use fixed 12–24px margins against the viewport, not the safe area. This matters in landscape and on the bottom row of narrow Settings.
- There is no `apple-touch-startup-image`, so dark-mode users may see a white launch flash.

## Blockers

None. A device is needed for final confirmation.

## Suggested next step

Install on an iOS 27 device and run the checks above. If the colour sticks after state changes, decide whether the mapping rules are worth keeping or whether to fall back to a single `bg-base` strip.
