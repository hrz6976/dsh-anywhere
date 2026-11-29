# Cold boot: defer published plugin media

## Inherited context
The previous trace identified the compressed base image as the largest cold-start wait. Keep the single archive GET, workspace behavior, plugin roster and offline support.

## Work done
The browser build emits exported client images and fonts at their normal document-relative plugin URLs instead of carrying them inside the VFS and copying their bytes back to the page. The worker's synchronous host imports stay unchanged; the packer already splits async JavaScript chunks. Offline installation starts after the UI handoff and precaches each emitted media URL using the client build's encoding.

## Measurements
Image: 16,335,161 → 13,453,487 bytes (−17.6%); 43 media assets moved. Fresh persistent profiles, same local server delaying each 64 KiB of archive by 20 ms, one before/after pair per browser, opposite variant order. Navigation to UI mount:

| Browser | Before | After |
| --- | ---: | ---: |
| Chrome | 7.20 s | 6.34 s |
| Edge | 7.32 s | 6.34 s |

Both variants fetched the archive once, and both optimized runs loaded the composer and decoded onboarding artwork offline after installation. This reduces time-critical bytes, not total installed bytes. No deployment.

## Next step
Compare production cold timings before adding parallel transfers. Moving arbitrary host modules to lazy archives is not safe for the synchronous module loader.
