# Handoff Note — 011052 · claude · estimated-browser-reach

## Inherited context

The user asked how many users can currently meet the unkernel Linux VM's browser requirements. This is the reach question behind the Linux VM swap: once just-bash is removed, browsers without JSPI have no shell. Read against `vendor/unkernel` at `3ef745b` (`README.md`, `docs/index.md`, `docs/1.sdk/0.index.md`, `js/core/support.ts`) and `src/worker/vm/boot.ts`. The iOS constraints in [301756-gemini-researched-ios-and-erofs.md](301756-gemini-researched-ios-and-erofs.md) still hold. This note adds the market-share numbers.

## Work done this session

- [x] Found the hard runtime requirements in unkernel's own support check.
- [x] Pulled current browser-share and iOS-version data from the web (StatCounter, caniuse, TelemetryDeck, Statista, iOSRef, Cloudflare via Martech.zone, W3Counter).
- [x] Produced an estimate of current reach and the trend.
- [ ] No code was changed and nothing was committed.

## What unkernel requires

`checkSupport()` (`vendor/unkernel/js/core/support.ts:50`) reports a browser as unsupported (`ok: false`) only for three reasons:

| Check | Hard? | Notes |
|---|---|---|
| WebAssembly | yes | universal |
| BigInt | yes | universal |
| **JSPI** (`WebAssembly.Suspending`) | **yes** | the gate. Chrome/Edge 137+, Firefox 153+, Safari 27+ (every iOS/iPadOS 27 browser), Samsung Internet 30+, Opera 121+ |
| memory64 | no | reported only |
| Cross-origin isolation | no | only enables SMP (`cpus > 1`). `boot.ts` uses `cpus: 1`, so it doesn't matter for us today |

`src/worker/vm/boot.ts` `bootOnce()` throws when `!support.ok`, and `getVmStatus()` exposes the report to the UI.

## Estimate (as of 2026-12-01)

**About 76% of global web users, likely between 72% and 80%. Desktop is about 85%; mobile is about 70%.**

Shares are StatCounter all-platform figures for October 2026 (November's were not yet published). The "on a supported version" column is my own judgement.

| Browser | Share of all users | On a supported version | Can run unkernel |
|---|---|---|---|
| Chrome 137+ (shipped May 2025) | 68.8% | ~96% | ~66% |
| Edge 137+ | 5.3% | ~96% | ~5.1% |
| Firefox 153+ (shipped mid-2026) | 2.6% | ~80% (ESR 140 users can't) | ~2.1% |
| Opera 121+ | 2.2% | ~70% (Opera Mini can't) | ~1.5% |
| Samsung Internet 30+ | 2.0% | ~70% | ~1.4% |
| Safari 27 (macOS and iOS) | 16.6% | ~17–20% | ~3% |
| Chrome/Firefox on iOS < 27 | counted under Chrome above | none (they run on Safari's engine, WebKit) | about −3% |
| UC, QQ, others | ~2% | none | 0 |
| **Total** | | | **≈ 76%** |

**Where the numbers are weak:**

- **iOS 27 adoption is the biggest unknown.** Web-traffic trackers put iOS 27 at about 16–17% of iPhones (StatCounter, Statista, iOSRef). App analytics puts it at about 36% (TelemetryDeck, end of October). That spread moves the total by a few points.
- **StatCounter counts Chrome on iOS as Chrome.** On iOS it only works on iOS 27, hence the ~3% subtraction.
- **Trackers disagree on Chrome's share.** Cloudflare and W3Counter put it anywhere from about 67% to 77%, which moves the total by about ±3 points.
- **There is no published global percentage.** caniuse lists the JSPI support matrix but not a usage figure, so the total is my own calculation.

**Trend:** almost the whole gap is iOS < 27. iOS 26 peaked around 86% adoption about a year after release, so expect about 90% coverage by mid-to-late 2027. Desktop is already near its ceiling.

## Current state

| File / Path | State |
|---|---|
| `main` | At `0f9a8dc`. The user's uncommitted edits to `src/worker/vm/boot.ts`, `src/worker/vm/fs-client.ts` and `scripts/build-alpine-erofs.ts` were not touched |
| `vendor/unkernel` | `3ef745b` (v0.3.0-261130), unchanged |
| This note | New, not committed |

## Key decisions

| Decision | Why |
|---|---|
| Treat JSPI as the only gate that matters | It is the only hard check that isn't universal. memory64 and cross-origin isolation are optional |
| Use StatCounter all-platform figures as the base | It is the most widely cited source and splits by browser version. Other trackers are quoted only to show the range |
| Count iOS third-party browsers as unsupported below iOS 27 | Every iOS browser runs on WebKit, so the iOS version is the gate |

## Open tasks for the next agent

1. Once StatCounter's November 2026 data is published, check the iOS 27 and Safari rows and update the total.
2. Check that the UI shows a clear message when `getVmStatus().support.ok === false`. About 1 in 4 visitors, and most iPhone users today, will see it. 301756 recommends telling them they need iOS 27 or later.
3. Product decision for the user: removing just-bash (010225, step 3 of the order of work) leaves about 24% of users with no shell. Decide whether that's acceptable now or whether the swap should wait for wider iOS 27 adoption. The principles rule out a long-lived dual path, so this is a timing question, not an argument for a fallback.

## Blockers

None. The estimate's accuracy is limited by how much the iOS 27 adoption figures disagree.

## Suggested next step

Bring task 3 (the timing of the just-bash removal against current reach) to the user before deleting just-bash.

## Sources

- https://caniuse.com/wf-wasm-jspi
- https://caniuse.com/mdn-webassembly_jspi
- https://gs.statcounter.com/browser-market-share/desktop-mobile-tablet/worldwide/
- https://gs.statcounter.com/browser-market-share/mobile/worldwide
- https://gs.statcounter.com/ios-version-market-share/
- https://telemetrydeck.com/survey/apple/iOS/majorSystemVersions/
- https://www.statista.com/statistics/1118925/mobile-apple-ios-version-share-worldwide/
- https://iosref.com/ios-usage
- https://technologychecker.io/blog/browser-market-share
- https://martech.zone/browser-market-share/
- https://www.w3counter.com/globalstats.php
- https://blog.openreplay.com/jspi-javascript-wasm-bridge/
