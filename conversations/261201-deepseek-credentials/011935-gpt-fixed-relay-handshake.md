# CI and DeepSeek account login

The earlier credential restore change covers OPFS file permissions. This investigation reproduced an earlier failure in auth_init. Production relay WebSocket opens intermittently failed or timed out before the upstream request. Other attempts reached the DeepSeek authorization page. Both callback delivery paths completed with a simulated provider in an isolated Chrome profile.

PR #2 retries the opening handshake once and checks that only one POST reaches the upstream server. It also fixes the guest curl smoke test by verifying the status and body of the same example.com response. GitHub's zen endpoint returned 403 in the previous main run.

Local typecheck, build, 19 unit tests, and focused Chrome curl and sign-in tests passed. GitHub Actions run 46636328409 passed the build, Chrome, WebKit and network jobs. The PR awaits review and deployment. Verification with real account approval remains open. For any continued failure, collect the browser, hostname, step reached and displayed error, without collecting callback URLs or credentials.
