# 交接记录 — 231316 · gpt · fixed-resource-links

## 继承的上下文

本地调研记录 `conversations/261223-legacy-chromium-compat/231228-gemini-researched-legacy-chromium.md` 记录了 Chrome 126 打不开子智能体对话。用户希望能自动兼容的功能无需手动开关。

## 本次完成的工作

- [x] 统一处理旧版 Chromium 将自定义协议主机留在路径中的情况。
- [x] 使用现有 Playwright 用例验证本地工作区的子智能体导航。

## 当前状态

| 文件 | 改动 |
| --- | --- |
| `patches/deepseek-harness.patch` | 在资源类型识别、侧边栏路径匹配和子会话解析三个入口兼容旧 URL 解析结果。 |

补丁已通过 `git apply --cached --check`。在 Chrome 126、132、136 仅启用 JSPI 及 Chrome 137 默认配置上，`subagent navigation in local workspaces` 均通过。

## 待办

后续升级 Harness 时保留这条端到端用例，检查上游是否已统一资源 URL 解析。

## 关键决策

保留浏览器原生 URL 解析。仅在特定协议缺少主机名时从路径提取，避免修改全局 URL 行为或要求用户启用第二个实验选项。

## 阻塞项

无。未在国产定制内核上单独复测。

## 建议下一步

在同一份上游补丁中单独处理 PDF.js 预览兼容性。
