# 交接记录 — GPT · 省去本地插件的仓库查询

## 继承的上下文

见 [创造模式本地插件](../261215-workspace-commits/151547-gpt-enabled-local-plugins.md)。iOS 上安装或更新插件时偶发 Node 崩溃，聊天界面仍可用。读取 pnpm 默认仓库也会启动完整的 WASIX 进程。

## 本轮工作与当前状态

- [x] 在 `patches/deepseek-harness.patch` 中调整插件管理器的检查和安装路径，并补充上游测试。
- [x] 对本地目录沿用已配置的仓库选项，跳过 `readProfileRegistry`。实际安装仍交给 pnpm，远端包继续按原有逻辑选择仓库。

## 关键决策与验证

目录清单可以直接从磁盘读取。将改动放在区分安装来源的插件管理器内，保留通用命令的完整行为。两项回归测试在旧实现上失败。修复后执行 `pnpm exec vitest run packages/boot/plugin-manager`，19 个文件中的 499 项测试全部通过。完整补丁能应用到锁定的 Harness 提交，也能从当前上游工作区反向校验。

## 未验证项与下一步

尚未用真机复现用户的具体插件。后续应检查同一 profile 的多个 pnpm 请求是否同时分配运行时，记录启动次数和退出状态。
