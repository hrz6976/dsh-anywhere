# 交接记录 — 011338 · gpt · documented-vendor-updates

## 已有背景

[上次升级](301659-gpt-updated-harness.md)的 [CI 与生产部署](https://github.com/hrz6976/dsh-anywhere/actions/runs/52716747441)已通过。本仓库原有技能只覆盖原子提交。

## 本阶段工作

- [x] 新增 `.agents/skills/update-vendor/SKILL.md`，写明定版、补丁重放、验证与提交步骤。
- [x] 加入推送后跟踪到部署结束的要求。失败时及时定位，单独提交修复，再跟踪新 SHA。

## 当前状态

`quick_validate.py` 通过。用 `gh run list --commit` 核对上次推送，匹配到完整 SHA 与成功的 CI 运行。

## 待验证项

在本轮 unkernel 升级中验证从推送到生产部署的流程。未人为制造 CI 故障。

## 关键决策

按推送 SHA 匹配运行，避免误读其他提交。仅对有证据的临时故障重试。

## 阻碍

无。

## 建议下一步

核对 unkernel 新版与已发布 Wasm 内核的兼容性，按新流程跟踪推送。
