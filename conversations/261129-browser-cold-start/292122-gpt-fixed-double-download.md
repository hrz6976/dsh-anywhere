# Handoff — cold-start archive transfer

## Inherited context
The PWA must boot its worker from a versioned VFS image and support offline reloads.

## Findings and changes
- On the original build, fresh profiles of installed Chrome and Edge each completed two local image requests with full-sized bodies. The host fetches the image to boot; SW installation independently precached it with HTTP-cache bypass.
- On the live build, a standalone archive GET transferred 16,335,161 bytes in 21.3 seconds on the test connection. The browser runs were still showing “Loading plugins…” at 78 seconds (Chrome) and 94 seconds (Edge). These observations do not attribute all elapsed time to duplicate transfers.
- Moved SW registration after the host handshake in `src/page/bootstrap.ts`. In `src/sw/sw.ts`, installation reuses the HTTP cache for build-versioned URLs and revalidates unversioned entries.

## Verification
Typecheck and build passed. Served the new dist locally behind a counting HTTP reverse proxy. In sequential fresh persistent profiles of installed Chrome and Edge, each origin saw one image GET through SW activation; the composer mounted again offline with no further origin request. No deployment.

## Next step
Compare production cold and warm runs after deployment. The base archive still expands to 63.3 MB before mounting. Profile the image packer's mandatory vs. lazy package contents before removing anything.
