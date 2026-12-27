# 交接记录 — 271950 · gpt · updated-harness

## 已有背景

沿用 [上次升级](../261224-harness-browser-upgrade/240104-gpt-updated-harness.md) 的子模块与浏览器补丁分工。起点为 0.4.0-alpha.1。

## 本阶段工作

- [x] 更新 `vendor/deepseek-harness` 至 `a27af8b27`，重放 `patches/deepseek-harness.patch`。目录菜单保留 `hostId`，Worker 同时加载上游和浏览器的配置。

## 当前状态

`plugins/browser-workspace/src/client.tsx` 将浏览器文件传输限制在本地目录。README 已同步上游版本和会话搜索范围。

补丁重放与工作树一致。上游两项聚合检查和 143 项相关测试通过，浏览器构建和文件菜单回归通过。

## 待验证项

浏览器仍只能按会话标题搜索。完整 macOS 原生辅助程序尚未通过本机编译。

## 关键决策

Worker 没有 `node:sqlite`，保留上游对 SQLite 搜索插件的禁用设置。浏览器 SSH 继续使用 WASM，避免要求客户端安装 OpenSSH。

## 阻碍

本机 Swift 编译 `cua-macos` 时报告并发隔离错误。上游构建使用 `DSH_SKIP_CUA_HELPER_BUILD=1`，不影响浏览器功能。

## 建议下一步

在 GitHub Actions 的 Linux 构建中核验新的子模块固定版本和补丁。
