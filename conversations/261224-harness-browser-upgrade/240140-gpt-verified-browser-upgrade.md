# Handoff Note — 240140 · gpt · verified-browser-upgrade

## Inherited context

The browser fork moved from 9e7a09556 to dsh-v0.4.0-alpha.1 (e018ed8b9). See 240133-gpt-flushed-direct-commands.md for the last code change.

## Work done this session

- [x] Rebuilt dist/ as 044b6af7ab1f and checked all four tracked patches against clean indexes at their pinned commits.
- [x] In a disposable Chrome 159 profile, upgraded the available 0.3.0-rc.1 build to the final app on the same origin with service workers blocked. All 144 imported files, a second ZIP workspace, workspace and session identifiers, and mocked chat history survived. Edited files and a follow-up turn survived restart. Changing the main folder changed the export target.
- [x] Tested Chat, model selection, automatic titles, OPFS and CodeMirror on real Chrome 116 and 126. With only JSPI enabled on 126, verified Linux, multi-folder persistence, Word preview, subagent navigation, Edge.js PTC, and mounted Office, FFmpeg and ONNX outputs.
- [x] Verified the previous composer locked during six rapid session switches. Enter sent nothing during the lock and normal typing after each handoff reached the correct new session.

## Current state

The browser build, root typecheck, and both Harness aggregate checks passed. All 181 project unit tests, 388 upstream compaction tests and 181 upstream navigation and composer tests passed.

| Playwright run | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Chrome 159 | 99 | 6 | 3 |
| WebKit | 39 | 0 | 3 |
| Focused reruns of the six Chrome failures | 6 | 0 | 0 |

The full run started before the last fixes. The six reruns covered model selection, image reads, both live sign-in starts, the Wisp gateway and headless Chromium. Wisp and headless Chromium had timed out under load. The final workspace build separately passed seven checks across Chrome and WebKit including immediate reload without an explicit flush and read-only previews. Across runs, 144 distinct cases passed. Four cases were platform-specific and two required opt-in EasyTier integration infrastructure.

## Open tasks for the next agent

For a release, run the two external EasyTier cases with the intended relay and a compatible local binary.

## Key decisions

Use isolated profiles. The 0.4 workspace and schedule records cannot be read by 0.3. ZIP exports cover the main folder only. Model responses were mocked. Sign-in checks stopped at the authorization page and tested rejection of invalid callbacks.

## Blockers

No outstanding failures among the executed browser cases. The native desktop build was outside this browser verification.

## Suggested next step

Review the pinned patch and the changes below before publishing.

## Handoff notes

- [chore(vendor): update Harness to 0.4.0-alpha.1 and rebase browser patches](240104-gpt-updated-harness.md)
- [fix(workspace): seed Harness environments without replacing existing OPFS files](240105-gpt-fixed-workspace-seed.md)
- [fix(workspace): identify the main folder in ZIP exports](240106-gpt-clarified-zip-export.md)
- [test(files): verify read-only CodeMirror previews in browser workspaces](240107-gpt-tested-code-previews.md)
- [test(plugins): use the Harness 0.4 plugin details switch](240108-gpt-updated-plugin-tests.md)
- [fix(runtime): support disposable abort listeners for auxiliary models](240110-gpt-fixed-auxiliary-cancellation.md)
- [test(models): exercise separate Chat and title models in the browser](240110-gpt-tested-model-selection.md)
- [fix(browser): keep the model menu visible without CSS position-area](240118-gpt-positioned-model-menu.md)
- [fix(chat): lock the previous composer while opening a session](240120-gpt-locked-switching-composer.md)
- [test(models): match Harness input modalities for image reads](240120-gpt-declared-image-input.md)
- [fix(onnx): use Wasm when WebGPU lacks device adapter info](240122-gpt-checked-onnx-webgpu.md)
- [docs(build): provide the Harness client version for local sign-in](240128-gpt-versioned-local-client.md)
- [fix(opfs): flush completed browser VM commands before returning](240133-gpt-flushed-direct-commands.md)
