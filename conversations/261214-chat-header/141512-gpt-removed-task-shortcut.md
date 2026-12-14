# 交接记录 — 141512 · gpt · removed-task-shortcut

## 继承的上下文

见 conversations/261212-browser-agent-ssh/121610-gpt-s2-task-draft.md。提交 7e7a1c3 为 Chat 加了「新建 Agent 任务」。用户要求移除截图里的这个入口。上游 0.3.0-rc.1 没有该按钮。

## 本次完成

- 从 plugins/browser-workspace/src/client.tsx 删除按钮、草稿弹窗和标题栏注册。精简仅由 SSH 入口使用的会话属性。
- README.md 改为介绍在新会话中选择 Agent 预设。
- tests/e2e.spec.ts 验证聊天开始后没有该按钮，新会话仍可选标准模式。SSH 回归用例改用正常新会话入口，仍覆盖主机指纹确认、保留草稿及取消执行。

## 当前状态

旧版 375b7bf 上新增断言先失败，匹配到一个按钮。隔离副本按仓库固定的子模块构建，上游 9 个构建步骤、npm run typecheck 和 npm run build 通过。本地版本 8678fa49973b。Chrome 与 WebKit 共 5 个相关用例通过。使用模拟模型在同一段 Greeting 对话中对比截图，确认按钮已移除。

## 关键决策

原提交还收起了聊天模式的工作区和权限控件，这些变动与本次移除无关，保留上游补丁。保留标准模式、SSH 以及已有会话和草稿。

## 阻塞与限制

无本地阻塞。未使用真实模型或用户凭据。用户原有的子模块修改未纳入提交。

## 后续任务与建议下一步

跟踪本次 main 的 CI 部署，使用全新浏览器配置在 web.dpsk.dev 验证已开始的聊天标题栏和新会话入口。
