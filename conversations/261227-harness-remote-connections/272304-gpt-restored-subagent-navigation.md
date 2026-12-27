# 交接记录 — SSH 子代理侧栏导航

## 已有背景

[上游右侧栏](272303-gpt-restored-ssh-sidebar.md) 已接通 SSH 文件和终端。子代理行仍受浏览器补丁的单独限制。

## 本阶段工作

- [x] 删除 `SubagentRowActions.tsx` 的 SSH 特判，恢复上游侧开按钮，同步 README 和端到端测试。

## 当前状态

`patches/deepseek-harness.patch` 不再修改子代理行。`tests/e2e.spec.ts` 在原构建上复现了 SSH 侧开入口缺失。修改后 Chrome 已通过本地和 SSH 并排查看测试，并确认点击 SSH 子代理行仍可进入完整会话。整轮本地单元测试 200 项通过。

## 待验证项

待推送后核对 GitHub Actions 的 Linux 构建、浏览器分片和部署结果。

## 关键决策

父会话与子代理的并排查看沿用上游实现，主机选择和模型工具权限保持独立。

## 阻碍

无。独立的 EasyTier 出口用例需要本机提供 easytier-core，未包含在本地通过项中。

## 建议下一步

核对推送提交与 CI 所用提交是否一致，检查所有分片和部署任务。
