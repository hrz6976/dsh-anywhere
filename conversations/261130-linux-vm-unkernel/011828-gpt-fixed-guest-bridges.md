# Guest filesystem, media bridges, and Linux paths

## Inherited context

Continued from `011805-gemini-diagnosed-fs-and-paths.md`. Gemini had started the chunk protocol and FFmpeg changes in the shared tree.

## Work completed

- Finished the vsock filesystem transport and 4 MiB chunked reads and atomic writes. Guarded writes recheck the destination version at commit, and reads detect version changes between chunks.
- Updated FFmpeg staging, overwrite handling, concat inputs and output collection. Guest command buffers transfer to the worker, and MEMFS takes ownership of media inputs. Office preserves host VFS ownership while transferring fresh guest reads.
- Published all five CLI aliases in the three standard executable directories. The Python image contains 34 fonts, Fontconfig aliases and a prebuilt cache, and Matplotlib CJK defaults.

## Release and verification

The release uses core `363163a7e2b4`, Python `96ba6946193a`, and Cloudflare Worker `b3423ecd-3306-4cc3-bc04-25f12aa3b11b`. The production build used the CDN base. R2 returned the expected 128-byte range with an immutable cache header. Wrangler deployed with container rollout disabled. The hosted manifest matched the local release.

TypeScript, 13 unit/VM tests, and 7 Cloudflare tests passed. The worker-hosted kernel wrote 160 MiB in 173 ms and read it in 153 ms with matching SHA-256. The regression suite also exercises simultaneous version-guarded replacements and FFmpeg overwrite refusal. A fresh Chrome profile completed a production workspace import and byte-for-byte readback of 5 MiB plus three bytes.

## Open tasks and blockers

The three requested fixes are deployed. The optional libx265 experiment with `pools=none:frame-threads=1` timed out after 15 seconds on a one-frame encode. Encoder defaults remain as shipped by FFmpeg. Local commits were not pushed.
