# 交接记录 — 011344 · gpt · updated-unkernel

## 已有背景

延续[前次更新](301658-gpt-updated-unkernel.md)，按[新流程](011338-gpt-documented-vendor-updates.md)检查两项上游。Harness 的默认分支、发布标签与当前 `dsh-v0.4.1-alpha.1` 一致，没有升级。

## 本阶段工作

- [x] 将 `vendor/unkernel` 和 README 由 `3aa13b1` 更新到 `9734344`，共 12 个上游提交。核对网络补丁在新旧版本重放的内容，保留原补丁。
- [x] 将上游新的磁盘和 HTTP 测试应用到旧版宿主，复现两项异步写入落盘失败和一项响应头失败。新版三项都通过。

## 当前状态

unkernel 类型检查、286 项宿主测试和使用指定 Wasm 的 23 项 API 测试通过。独立工作区按暂存内容运行预构建校验、类型检查、构建、199 项单测和 7 项 Cloudflare 测试均通过。Chrome 12 项、WebKit 5 项通过，WebKit 按原条件跳过仅支持 Chrome 的 Git 工作区用例。

## 待验证项

推送后核对该提交的 GitHub Actions、生产部署与线上构建编号。本地没有重编 Wasm 内核。

## 关键决策

最新的 `graphics-v0.3.0-261230-9cf4f18` 属于独立图形组件。npm 上的 `unkernel` 仍为 `0.3.0-261211-8c60aa6`，预构建输入摘要不变。

## 阻碍

已解决。首次单测早于构建结束，缺少 dist 清单。临时目录用符号链接引用子模块还会让打包器重复引入运行时代码，Chrome 启动超时。改用完整的 Harness 和 unkernel 目录，构建完成后再跑测试，全部预期用例通过。未改动用户的 OCR 文件和未跟踪测试。

## 建议下一步

按 `.agents/skills/update-vendor/SKILL.md` 跟踪本次推送。如有升级引起的失败，定位并在独立提交中修复。
