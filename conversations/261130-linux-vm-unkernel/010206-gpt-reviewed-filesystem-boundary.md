# Handoff · Packed web filesystem audit · 1 December 2026

## Inherited context

The [Linux architecture synthesis](301821-gemini-synthesized-linux-architecture.md) places workspaces on guest ext4 backed by OPFS and keeps Harness session and credential storage in the browser Worker. This review investigated the assumption that replacing the Cordis filesystem provider would cover all workspace access. The web profile also reaches workspace files through Node builtins and browser-owned VFS helpers.

## Work completed and current state

Read-only source audit on `main`, with Harness at `841f76d3c` plus working-tree changes and unkernel at `v0.3.0-261130-3ef745b`. The audit followed `scripts/pack-dist.ts` through the base and web profiles, optional bundles, connector bundles and browser workspace plugin. The existing packed image contained 362 distinct `@deepseek-ai` package directories. Lazy archives contributed no extra package names in that scope. Feature selection, presets and platform gates determine which code executes.

This note is the only file produced by the audit. The staged changes to `.gitmodules` and `vendor/unkernel`, and the dirty Harness checkout, predate it. The VM integration, throughput, busy-guest latency and recovery behavior still need runtime verification.

## Recommended design

Use one guest filesystem service with two interfaces. Give `ctx.fs` coarse operations carrying the session policy and version guards. Route the async Node operations used by trusted upstream consumers to the same files, with explicit roots for each service. Keep session records, credentials and the package loader host-local. Use one public workspace spelling, preferably a bind at `/workspaces`, in the registry, session headers, guest processes and returned paths.

The active base-profile Cordis row is **`fs-sandbox`**. It extends `fs-local` and adds a per-mutation policy fence. Retaining it over remote POSIX calls would preserve useful editing behavior, but its policy relies on synchronous root canonicalization and a precheck separate from publication. Its directory list also resolves and probes children sequentially. If the guest includes a compatible Node runtime, evaluate reuse of upstream filesystem mechanics there before reimplementing diff and edit semantics. [Base profile](../../vendor/deepseek-harness/packages/bundle/base/cordis.patch.yml) · [Local provider mechanics](../../vendor/deepseek-harness/packages/fs/fs-local/src/fsio.ts)

Upstream SSH offers a precedent for request shapes, cancellation, version guards and guest-side enforcement. Its headless consumers can use remote coordinates, while web registry and session startup still access Node directly. The SSH filesystem provider lacks watching and declines host-path mapping. The separate experimental SSH environment only affects code explicitly submitted to its daemon. Neither system transparently handles packed web callers. [Upstream SSH design](../../vendor/deepseek-harness/docs/subsystems/ssh.md)

## Call sites to carry into implementation

Paths below are relative to `vendor/deepseek-harness/packages/` unless otherwise indicated.

| Surface | Implementation detail |
| --- | --- |
| Registry, session startup, browser control port | `workspace/workspace/src/{entity,index,paths}.ts` and `api/session-controller/src/agent.ts` need guest mkdir, realpath and stat. In the browser repo, `src/worker/opfs-mirror.ts` seeds the old default workspace and README. Create the directory before publishing the host record. Update `src/worker/workspace-ops.ts` for ZIP, usage and file helpers. Confine ZIP traversal at the guest directory, including symlinks. |
| Composer completion and directory picker | `context/file-reference-local/src/search.ts` walks cwd using lstat and typed readdir. `host/directory-picker-browse/src/index.ts` needs opendir, incremental reads, close and mkdir. The open-in-app backend may stat a selected path when enabled. |
| Skills and instructions | Project skill reads use the provider, but `skill/skill-filesystem/src/index.ts` also uses host probes, Chokidar and watchFile for project roots. Cover creation of a previously absent skills directory. Preserve host access to bundled skills and global instructions. |
| Turn-end diff | `deliverables/workspace-changes/src/{recorder,git,capture}.ts` mixes direct fs and guest Git. Both need the same scratch object store and private index. Inject a guest-visible scratch root at recorder construction. Exercise the existing-index copyFile path and non-Git capture. |
| Office preview and conversion | `document/office-kit/src/index.ts` reads authorized workspace bytes through the provider, then stages them under a private temp directory. Keep that scratch on the host with the browser Ream converter. The path returned by a conversion is separate. Configure a guest-visible outputDirectory and map it for `document/tool-document`. Office's synchronous engine lookup probes package files. |
| Attachments and spills | Route exactly `/dsh/home/attachments` to guest ext4, including objects, aliases, staging and request-image variants. Preserve file and directory fsync, including initialization of the physical root's parent. Map shared paths through processPathFromHostPath. Expose published bytes read-only to tools with no writable backing-path alias. Configure an explicit guest spill root so returned read/grep locators work and spill-local avoids its default mkdtempSync. |
| Optional and cross-store paths | Chat import stats its destination workspace. Worktree creation embeds fs calls in a guest child program. Creation recommendations validate a generated bundle under the session cwd and recursively copy it into the host install tree. Handle both copy endpoints and symlinks before publication. |
| Synchronous cwd checks | `sandbox/sandbox/src/roots.ts` uses realpathSync.native and statSync, and its canonicalizer can swallow errors. `boot/plugin-manager/src/plugin-reference.ts` realpaths the actual agent cwd for insideWorkspace. Runner diagnostics and external-subagent cwd validation use statSync/accessSync. Resolve these in their execution world or make the enabled call site asynchronous. |

For attachments, a host-to-guest mirror would require reconciliation after partial publication. A read-only attachment-only 9p export is viable if the product requires host reads while Linux is stopped. Otherwise ext4 storage keeps one durable copy and reuses the guest channel.

## Open tasks and acceptance criteria

1. **First L0:** boot one packed web session against one ext4 Git workspace with a tracked file and an existing index. Record any guest-path sync calls, including those caught upstream. Create the session through the UI, edit the file through the provider, change it again from Bash and check watcher delivery and rejection of the stale version. The turn-end diff must reflect the final bytes and leave the real Git index intact.
2. List directories with 1 and 100 entries, idle and under guest CPU load. Measure filesystem RPC count and elapsed p50/p99 separately. The coarse directory operation should take one service request at either size.
3. Upload a streamed file twice, cold-reopen the VM, and compare the bytes read by Harness and guest Python. Open a guest-created DOCX in the sidebar and read a converted output from a tool. Check a spill locator the same way.
4. Before broad rollout, test symlink changes during mutation, missing final components, rename and hard link across stores, abort/close of directory and file handles, and disconnect after publication but before acknowledgement. Preserve EXDEV and invalidate handles on restart. Test per-mode process and filesystem grants together.

The filesystem experiment can run with a local image and an offline repository. Distribution choice, production proxy hosting and VM-unavailable UX remain open in the prior synthesis. The next implementation decision is whether the guest can reuse upstream filesystem mechanics while meeting the confinement and round-trip checks above.
