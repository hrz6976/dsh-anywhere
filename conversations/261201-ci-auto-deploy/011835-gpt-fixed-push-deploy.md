# CI deployment on main pushes

## Inherited context

The previous release was deployed manually. See `conversations/261130-linux-vm-unkernel/011828-gpt-fixed-guest-bridges.md`. Its custom single-threaded LibreOffice engine had been available only through the local build cache and R2.

## Work and verification

Commit `cb9ffc3` tracks the compressed Office WASM distribution, packages it on each build, and tests the published runtime directly. Browser tests load the artifact locally. The production manifest names the CDN. CI preserves the hidden Wrangler asset rules and deploys after the required build and browser jobs pass on a main push. Manual dispatch remains available.

Local checks passed for typechecking, the production build, 13 unit and VM tests, seven Cloudflare tests, 26 Chrome tests and 12 WebKit tests. The WebKit project skipped its 14 Chromium-only scenarios. All 34 fonts staged in an empty cache. Actionlint and Wrangler's deployment dry run passed.

## Next release

The changes are committed locally. The next push to main will exercise GitHub Actions and the configured Cloudflare secrets. Pushes publish the Worker and site assets with container rollout disabled. For a container update, use the manual workflow on main.
