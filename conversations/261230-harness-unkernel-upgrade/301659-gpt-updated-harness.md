# 交接记录 — 301659 · gpt · updated-harness

## 已有背景

从[上次固定的 0.4.0-rc.1](../261227-harness-remote-connections/271950-gpt-updated-harness.md)升级，使用[本批更新的 unkernel 宿主](301658-gpt-updated-unkernel.md)。

## 本阶段工作

- [x] 将 `vendor/deepseek-harness` 固定到 `dsh-v0.4.1-alpha.1`（`c66d09512`），重放并核对 `patches/deepseek-harness.patch`。
- [x] 适配 Cordis 的 `ctx.use`、文件创建权限和写入条件。移动文件时，挂载目录用目标文件的元数据检查版本。
- [x] 同步 README、运行时探针与会话模式、SSH、插件和文件工具测试。

## 当前状态

初次浏览器验证暴露了旧模式名称和 `writeText` 参数变化。修正后，Harness 构建、两项聚合检查、228 项上游测试、浏览器构建、199 项项目单测、7 项 Cloudflare 测试和 37 项浏览器用例通过。网络用例的本机 DNS 处理见同批 unkernel 记录。

在独立 Chrome 配置里从本机原有 0.4.0-alpha.1 构建升级到 0.4.1-alpha.1，确认原有对话、后续消息和工作区文件在重启后可读。使用模拟模型并阻止 Service Worker 注册。

## 待验证项

推送后按提交 SHA 检查 GitHub Actions 的构建、测试、旧版 Chrome、WebKit 与部署。本地使用 `DSH_SKIP_CUA_HELPER_BUILD=1`，未验证 macOS 原生电脑操作助手。

## 关键决策

浏览器继续默认聊天，开启上游的聊天和传统模式选项，保留直接调用工具的工作流。智能体模式通过 PTC 执行程序。用户可在会话模式设置里调整选择。

## 阻碍

本地未跟踪的 `tests/unit/remote-transport.test.ts` 仍引用已移除的接口，项目单测排除了该文件。暂存区快照中没有这份旧测试或本地 OCR 改动，直接运行 `npm run typecheck` 与 `npm run prebuilds:check` 均通过。

## 建议下一步

核对本次推送的 CI 结果，确认生产部署对应这次升级。
