# Handoff Note — 130026 · GPT · implemented-updates

## Inherited context

The existing PWA caches a versioned boot image and serves its installed HTML for navigation. It already called `skipWaiting()` and `clients.claim()`. The previous page listener only registered after the UI mounted and reloaded on controller changes. A change could arrive before the listener, and an open task could be interrupted. Reproduced the absence of an update prompt by changing the release on a local origin and reconnecting an existing client.

## Work done this session

- [x] Start an explicit update check for existing installations during startup. Keep the first installation behind the UI mount so it does not compete with cold boot.
- [x] Check on foreground, back-forward cache restore, reconnect, and every 15 minutes while visible. Compare the installed worker's build with the page's bootstrap query even if the controller changed before the listener was installed.
- [x] Keep the existing Service Worker as the single installer. Include HTML and worker code in the build digest. Reject an index pointing at a different bootstrap during a partial rollout.
- [x] Add a localized, nonmodal notice and a build/status row under **Settings → DSH Anywhere → App updates**. Later dismisses one release for the current page. A normal navigation uses the installed release.
- [x] Before an explicit reload, await the workspace and active Linux VM flush plus any existing Tailscale and EasyTier node flushes. On error or a 15-second timeout, keep the page open and offer retry.

## Current state

| File | Change |
| --- | --- |
| `src/page/app-updates.ts`, `src/page/bootstrap.ts` | Update lifecycle, current and pending builds, save and reload |
| `src/sw/sw.ts`, `scripts/pack-dist.ts` | Installed build identification and matching shell validation |
| `plugins/browser-workspace/src/client.tsx`, `README.md` | Prompt, Settings and usage notes |
| `tests/e2e.spec.ts`, `tests/unit/app-updates.test.ts` | Real service worker rollout fixture and deterministic timing and save tests |

The Playwright fixture serves the built app under a private loopback origin and switches the build identifiers in its worker and HTML. It keeps shared dist files unchanged. It also serves one intentionally mismatched HTML response. The test covers Later with a draft, a deferred reload while offline, local file preservation, a manual check, failed installation and retry, and a subsequent release discovered on cached launch.

The initial regression test failed against the previous build. The implementation passed `npm run typecheck`, `npm run build`, and four unit tests in `tests/unit/app-updates.test.ts`. Seven targeted Playwright tests passed across Chrome and WebKit, including the mobile upgrade sequence on both engines. Two more Chrome tests in `tests/vm-boot.spec.ts` passed for lazy Linux startup and offline reload through local and cross-origin asset delivery. The fourth unit test reproduced a failed first install with an empty registration. The update check now retries registration instead of incorrectly reporting the current version as up to date. Rebuilt as `efb01a4786a2` and repeated the end-to-end upgrade test on both engines after this fix. Both passed.

## Open tasks for the next agent

1. After an authorized deployment, keep a regular tab and a home-screen installation open across the following deployment. Verify the installed and running IDs in Settings and that each page makes its own reload choice.
2. Verify that the production CDN returns matching `sw.js` and `index.html` and that the public distribution origin serves the corresponding immutable boot archives.

## Key decisions

| Decision | Rationale |
| --- | --- |
| Install automatically and let each open page choose when to reload | Reloading can disconnect SSH and interrupt a running task. Deferring leaves the page running. |
| Ask the active controller for its build | The active worker can answer offline, and no version endpoint or second caching mechanism is needed. |
| Reuse the existing storage flushes | No optional network or VM runtime is started just to apply an update. |

## Blockers

No local implementation blocker. Clients already running the old listener may reload automatically on this first transition. The new UI can only control pages that have loaded this release. Reload does not resume live processes or terminals. Installed home-screen lifecycle and actual CDN propagation were not exercised by the browser fixtures.

## Suggested next step

Verify the first production rollout using an existing installation without clearing its site data.
