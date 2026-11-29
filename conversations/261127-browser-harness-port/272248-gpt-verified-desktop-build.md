# Handoff · Installed desktop build validation

## Outcome

The installed DeepSeek Harness is **0.2.2-rc.5** for Darwin ARM64. Its release manifest specifies Node 24.21.0 and host protocol 4. The prior [feasibility assessment](272245-gpt-researched-browser-port.md) holds for this release. A dedicated Chrome profile can host the extension. Running the shipped agent loop there also requires code changes.

## Evidence from the installed app

The supplied `app.asar.unpacked/dsh/node_modules` directory contains native dependencies such as node-pty. The adjacent `app.asar` contains the JavaScript under `dsh/node_modules/@deepseek-ai/`. I read the archive and copied package code and metadata into a temporary directory for an isolated bundler probe.

The probe entry was `export * from "@deepseek-ai/dsh-agent-loop";`. Running esbuild with `--bundle --platform=browser --format=esm` against the extracted distribution failed on exactly five distinct imports. All were in the resolved entry graph.

| Package and entry | Failure | Proposed change for a browser build |
| --- | --- | --- |
| dsh-agent-loop/lib/index.js | node:crypto supplies randomUUID for generated session IDs | Reuse the shipped dsh-util-crypto UUID helper. |
| dsh-agent/lib/index.js | node:async_hooks supplies two AsyncLocalStorage instances. node:util/types supplies isPromise. | Preserve initiator and nested run context across awaits. Exercise overlapping calls, exceptions and cleanup. Check the return types at isPromise call sites before replacing it. |
| dsh-session/lib/index.js | node:path supplies isAbsolute for the session header's cwd | Define an absolute virtual workspace path and preserve the header validation contract. |
| dsh-llm/lib/index.js | node:module supplies createRequire to read the package version at module initialization | Inline the installed LLM package version during bundling. |

The shipped dsh-cordis-client-runner has a browser entry loaded through window.__ModuleLoader__. Its host apply function is empty. The dsh-base configuration registers agent-loop and session-persistence-jsonl. The JSONL backend imports filesystem, path and timer services. Passing the minimal bundle probe would establish module loadability only. A configured runtime still needs session persistence, a model adapter and tool implementations.

## Decision and next experiment

Keep the existing extension as the browser host and use a minimal browser-specific Harness composition. The app ships Cordis 4.1.0 while the extension lockfile inspected here specifies 4.0.1. Select and test a single compatible Cordis instance before sharing services between upstream and extension plugins.

Repeat the probe with the adapters above, then mount the upstream services in the sandbox with an in-memory session and scripted model. Interleave two distinct initiators across an await and one nested invocation. Assert each tool invocation retains the correct parent on success and failure. Then run the brokered file edit and recovery checks in the preceding note. Browser execution, full-profile bundling and live provider calls remain unverified. No installed application files or runtime code were changed.
