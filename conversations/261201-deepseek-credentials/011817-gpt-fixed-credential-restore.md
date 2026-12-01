# DeepSeek credential restore

## Inherited context

The browser profile already includes the upstream local credential provider. API-key setup succeeded in a fresh Chrome profile.

## Work done and current state

Updated src/worker/opfs-mirror.ts to restore the private credential document with mode 0600 when its OPFS mode entry is missing. The mirror writes bytes before it flushes its separate mode map. Explicitly recorded modes still take precedence.

Added a regression in tests/e2e.spec.ts that seeds an existing credential document without a mode entry and saves a second test key through onboarding. It failed before the fix in Chrome and passed after the fix in Chrome and WebKit. The production build and typecheck passed.

## Open tasks and blockers

Local verification is complete. The hosted deployment and the reporting browser profile were outside this verification.
