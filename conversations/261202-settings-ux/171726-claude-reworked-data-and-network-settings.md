# Data and Network settings rework

## Request

The Settings → General → 数据管理 panel showed technical details: OPFS, the Linux sandbox status, the file count and "已申请持久化". It could only import files into, or export, `/workspaces/default`. The user asked for four changes:

- Merge the storage row into the clear row and rename "清空…" to "清空".
- Export any workspace as a ZIP, picked from a list.
- Upload a ZIP as a workspace.
- Turn the Wisp proxy setting into a 默认 | 本地 | 自定义 selector, with the local setup command shown only under 本地.

## Changes

All UI changes are in `plugins/browser-workspace/src/client.tsx`. No page API or Worker changes were needed.

- **Data rows:** the group now has three rows: 上传工作区, 导出工作区 and 浏览器数据.
  - The 浏览器数据 row shows a short description and the bytes used. The persistence warning appears only when `navigator.storage.persisted()` returns false. The 清空 button keeps the existing confirm modal.
- **Export:** a `Menu` lists the workspaces from upstream's `ctx.workspaces`, limited to those whose path is in browser storage. Picking one downloads `<title>.zip` through `exportWorkspaceZip(path)`.
- **Upload:** pick one `.zip`. It is extracted into `/workspaces/<zip stem>`, then registered with `ctx.workspaces.create({ path })`. The plugin now injects `workspaces`.
  - A name counts as taken when a registered workspace already has that title, or when `readFile` finds that path. `readFile` resolves to null only for a missing path, and rejects for a directory. A taken name gets the suffix `-2`, `-3` and so on.
- **Removed row:** the old "import files into the default workspace" row is gone. Uploading files into a folder still works from the Files panel's right-click menu.
- **Wisp:** a `SegmentedControl` sets the mode from the saved `customWispUrl`: null is 默认, `ws://127.0.0.1:5001/` is 本地, and anything else is 自定义.
  - 默认 and 本地 save as soon as they are picked.
  - 自定义 shows the URL input and 保存 button.
  - A failed save puts the control back to the saved mode.
  - The 恢复默认 button was removed.

## Verification

- `npm run typecheck` and `npm run build` pass.
- The Chrome `settings` e2e test passes. It now exports `default.zip` from the menu and uploads a ZIP that becomes `/workspaces/uploaded`.
- The `wispAutoFallback` test was updated to use the 自定义 and 默认 tabs, and it saves the custom URL. It then fails at `expect(wispConnectTargets).toContain('docs.nocors.example:80')`. The same failure happens on the previous commit without these changes, so it is a pre-existing problem that remains open.
- The panel was not checked visually in a browser.

## Known limits

- A ZIP with a single top-level folder, such as a GitHub `repo-main/` archive, is extracted one level deep. Exports from this app are flat, so they round-trip cleanly.
- The plugin is not covered by the root `tsc` project. Type errors in it only show up when tsdown builds it.
