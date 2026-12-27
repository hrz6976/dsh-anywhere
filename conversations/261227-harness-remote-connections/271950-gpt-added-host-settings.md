# 交接记录 — 271950 · gpt · added-host-settings

## 已有背景

上游升级见 [271950-gpt-updated-harness.md](271950-gpt-updated-harness.md)。rc.1 允许插件打开指定设置分区。

## 本阶段工作

- [x] 在工作区主机列表增加「管理主机…」，切换到主机设置时保留草稿、预设和工作区。

## 当前状态

`plugins/browser-workspace/src/client.tsx` 调用 `settingsNavigation`，`tests/ssh-ux.spec.ts` 覆盖打开与返回，README 说明入口。

Chrome 的主机选择、草稿保留和设置跳转用例通过。

## 待验证项

未在 iPhone 真机检查系统选择器。

## 关键决策

复用上游设置导航，无需额外修改子模块。

## 阻碍

无。

## 建议下一步

在移动设备选中 SSH 工作区后打开主机管理，返回并核对草稿。
