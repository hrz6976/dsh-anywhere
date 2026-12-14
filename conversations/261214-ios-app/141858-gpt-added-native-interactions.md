# 交接记录 — 141858 · gpt · added-native-interactions

## 继承的上下文

见 conversations/261214-ios-app/141857-gpt-added-vm-profiling.md。沿用现有工作区插件和网页实例编辑器，把 Build 6 的两项原生能力按同一个桥接边界整理入库。

## 本阶段完成

- [x] 只在 iOS 宿主启用触觉反馈、开关和扫码入口。
- [x] 扫码和图片使用同一套一次性邀请校验，保留人工确认。

## 当前状态

| 文件 | 改动 |
|---|---|
| `ios/NativeBridge.swift`、`ios/InstanceScanner.swift` | 前台来源检查、用户点击校验、触觉节流与相机生命周期 |
| `ios/Info.plist`、字符串目录、Xcode 工程 | 相机用途和扫码提示的中英文资源 |
| `plugins/browser-workspace/src`、`src/shared/dsh-instances.ts` | 设置和审批插槽、原生调用、实例输入校验 |
| `tests/unit`、`tests/instances.spec.ts` | 能力开关、拒绝和取消、票据校验与浏览器回归 |

暂存区通过 8 项单测、TypeScript、iOS 打包与模拟器启动。此前已完成 7 项 Chrome 和 WebKit 回归并核对模拟器界面。未实测真机扫码和触感。

## 下一阶段任务

1. 为签名包增加媒体权限用途检查。
2. 修复 Build 6 的语音输入崩溃并复测。

## 关键决策

| 决策 | 理由 |
|---|---|
| 只接入固定操作，用户点击后才开启扫码 | 限制网页可调用的设备能力 |
| 只在确认后连接，收藏剥离凭据 | 避免自动访问与保存票据 |

## 阻碍

Build 6 缺少麦克风用途说明，不能作为语音输入修复版发布。

## 建议下一步

在旧签名包上先验证新增麦克风测试失败，再更新权限资源。
