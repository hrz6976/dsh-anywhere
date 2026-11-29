# Handoff · Browser port feasibility

## Finding

A browser can own a coding turn from prompt assembly through streamed tool calls, file edits, and a final answer. This extension already implements that sequence with its own loop. Running the upstream loop inside the extension is a separate, plausible port. The first engineering question is whether upstream can preserve agent identity across overlapping asynchronous operations in a browser.

## Inherited context and investigation

Inspected extension commit `2eddd51` and the adjacent reference checkout at `../deepseek-harness-on-vue/ref_repos/deepseek-harness`, commit `99f6f02fecdb7dff40c3fbc9470f5907c29f74ca`. Upstream's existing `dsh web` starts a Node host serving a browser UI. A Harness profile selects bundles and configuration at boot. A new browser-targeted composition can use that idea, provided its entry point and imported modules can actually load in Chrome. [Upstream architecture at the inspected revision](https://github.com/deepseek-ai/deepseek-harness/blob/99f6f02fecdb7dff40c3fbc9470f5907c29f74ca/docs/architecture.md)

| Capability | Evidence in this extension | Porting decision |
| --- | --- | --- |
| Turn execution | `src/plugins/loop.ts` assembles requests, handles tool rounds, propagates cancellation and checkpoints at safe points. `src/plugins/compaction.ts` handles context growth. | Use this implementation as the behavioral baseline. Exercise upstream session, agent, prompt and tools services together before replacing it. |
| Model access | `src/extension/broker-llm.ts` and `openai-stream.ts` handle provider traffic in the trusted shell. | Adapt streamed chunks, tool IDs, finish reasons and aborts to upstream's LLM contract. Keep keys in the shell. |
| Coding workspace | `src/kernel/opfs-store.ts` and `src/plugins/tools/file-editor.ts` provide private browser storage and edits. | Start with a fixture in OPFS. To edit a real checkout, add a trusted directory picker and broker paths relative to the granted handle. Handle revoked permission and external edits. [Chrome file access](https://developer.chrome.com/docs/capabilities/web-apis/file-system-access) |
| Extensibility and page interaction | Cordis mounts capabilities in a shared sandbox. The broker checks grants. Content scripts inspect pages and preview, apply and revert DOM patches. | Retain these as host adapters. A DOM patch affects the rendered page. A source change belongs in the workspace. |
| Execution tools | Current extension supports Streamable HTTP MCP and sandboxed JavaScript. | Native Git, arbitrary project test commands, language-server binaries and local stdio MCP require an executor. For full desktop fidelity, use upstream's local host. For a browser-owned loop, expose only the needed execution tools through an optional local or remote adapter. |

## What a separate profile buys

Use a dedicated Chrome user-data directory for the prototype. It gives the agent its own browsing sessions, extension state and grants, and can be discarded after testing. The user opens target pages inside that profile. A page open only in the everyday profile is outside this extension instance's tab scope. The Chrome profile supplies neither a shell nor access to a repository. Upstream's Harness profile controls plugin composition independently. The extension's provider profiles select model endpoints and credentials. [Chromium profile layout and launch option](https://chromium.googlesource.com/chromium/src/+/main/docs/user_data_dir.md)

For browser-native work, keep one loop owner in an open extension document. The existing sandboxed panel is sufficient for a first experiment. If work must continue across panel closes, evaluate a dedicated extension tab that owns the sandbox and let panels reconnect to it. Persist completed steps and mark interrupted tool calls for reconciliation before resuming. Both panel closure and service-worker shutdown need explicit handling. [Chrome worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle)

## Upstream compatibility findings

In the reference checkout, `packages/core/agent-loop/src/index.ts` imports Node's UUID generator, which has a straightforward Web Crypto equivalent. More consequentially, `packages/core/agent/src/index.ts` uses two instances of Node's AsyncLocalStorage for initiator identity and nested runs. A global current-agent variable would misattribute concurrent operations after an await. Investigate explicit invocation context or a browser-specific agent service. Also inspect the session entry's Node path checks, the LLM attribution module's createRequire, and filesystem-backed settings. Audit the production import graph to distinguish reachable dependencies from optional plugins and type-only imports.

## Current state and next experiment

Source and documentation review only. No implementation, build, browser session or upstream compatibility test was performed. This note is the sole investigation artifact.

1. Create a minimal browser entry against the pinned upstream packages. Mount session, prompt, tools, agent and loop with an in-memory session and deterministic model adapter. Bundle for the browser and record each reachable Node dependency with its importing module.
2. Load that entry in the existing sandbox. Give the model a scripted tool call that edits a fixture through the existing broker, reads it back and returns the new contents. Verify upstream event order and exactly one edit. Interleave two asynchronous agent operations and verify each retains its initiator and tool result.
3. Repeat with the real streamed provider, cancel during a tool approval, and close the panel after a committed edit. Reopen and verify the restored transcript, file revision and absence of duplicate writes. Existing regression references include `tests/runtime-restore.test.ts`, `tests/approval-policy.test.ts` and `tests/openai-stream.test.ts`.
4. Adopt the upstream loop if those checks pass with maintainable adapters. If initiator propagation or other host assumptions require a substantial fork, retain the extension loop and test its externally visible turn behavior against pinned upstream fixtures. Choose a native executor only when a target workflow needs a specific host command.
