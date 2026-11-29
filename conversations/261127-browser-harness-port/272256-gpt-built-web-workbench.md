# Handoff · Standalone web harness

## Decision

The user clarified the target as a fully web-backed project for mainstream browsers, including iPhone Home Screen installations. This supersedes the Chrome-profile recommendation in [the desktop build investigation](272248-gpt-verified-desktop-build.md). The new sibling repository is [deepseek-harness-web](../../../deepseek-harness-web/README.md). It has its own runtime, no production dependencies and no build step.

## Implemented

The foreground page owns a sequential agent loop. An OpenAI-compatible provider can call list, read, write and exact-text replacement tools. The offline demo runs through the same dispatcher. IndexedDB commits workspace edits, protocol messages and the next step together, with revision checks for concurrent windows. Resume restores a pending task and its connection settings. The API key stays in page memory. A service worker caches the static shell. Text files enter through a standard file input and leave through download links.

## Verification

From the new project, with the static server on port 8432, ran `CHROME_CHANNEL=chrome npm test`. Chrome, Firefox and WebKit all passed. WebKit used Playwright's iPhone 13 device settings on macOS. Each test reopened the app offline, ran the local demo, restored the file after reload, then called a local HTTP model fixture. The fixture requested a patch, failed the follow-up request, and accepted the saved tool result after reload and resume. The exported text matched the requested edit.

## Next work

The [project README](../../../deepseek-harness-web/README.md) gives setup, device acceptance steps and the implementation sequence. First verify actual iPhone installation, standalone cold launch and file export on HTTPS. Check a live provider's CORS and tool-call behavior with user-supplied credentials. Then add context budgeting, project import/export and a browser-isolated code execution tool. At present the workspace edits code and text. Executing project tests, loading upstream plugins and running local model inference are outside the implemented feature set.
