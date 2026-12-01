# Use unkernel’s mobile resource defaults

The iOS footprint review raised a sizing issue for iPads that send a desktop user agent. Unkernel’s web client detects touch input with a coarse-pointer media query. The host worker lacks that page signal.

The page now calls the pinned unkernel autoMemoryMiB helper directly and sends its result in the existing control handshake. The worker passes that size to createKernel on every boot. The SDK supplies the allocation fallbacks and the bundled 4 GiB sparse disk. Office and FFmpeg already terminate their workers after five seconds idle and preserve cached assets.

Typechecking, bundling, and distribution packaging passed. In a persistent Playwright WebKit context using touch input and a desktop iPad user agent, Linux booted and reported 505208 kB of usable RAM and 4103904 KiB of filesystem capacity on /data. The initial transient-context probe returned a storage/runtime error. Physical-device peak memory remains unmeasured.
