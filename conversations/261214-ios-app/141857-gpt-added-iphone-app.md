# 交接记录 — 141857 · gpt · added-iphone-app

## 继承的上下文

之前的 iPhone 开发版已在设备上运行，工程还没有入库。聊天、工作区与 Linux 共用本地服务，用户要求脱离公共 Wisp。已有的上游升级与本次工作分开。

## 本阶段完成

- [x] 整理可独立运行的 iPhone 工程、网页构建和本机 Wisp。
- [x] 处理安全区、下载分享、退后台保存、实例按钮尺寸与内存释放。

## 当前状态

| 文件 | 改动 |
|---|---|
| `ios/DSHApp.swift`、`ios/DSH.xcodeproj`、`ios/App.css` | SwiftUI 容器、WebKit 生命周期和界面布局 |
| `ios/{server,wisp,dial,wisp_test}.go` | 回环服务、TCP 转发、访问限制与协议测试 |
| `ios/prepare.sh`、`tsdown.config.ts`、`scripts/pack-dist.ts` | 将资源打包到独立的 iOS 目录 |
| `src/page`、`src/worker`、`plugins/browser-workspace` | iOS 登录、网络、更新与存储行为 |

从暂存区导出独立目录，按主仓库锁定的 Harness RC1 和 unkernel 版本构建。通过 `npm run build:ios`、`npm run typecheck`、`go test -race ./...` 以及 preferences、app-updates、wisp-fetch 的 19 项单测。模拟器 `--check-runtime` 返回 OPFS、Linux aarch64、退出码 0 和本机 Wisp。本轮没有重测外网连接。

## 下一阶段任务

1. 将已有 VM 和帧率分析工具隔离到专用编译条件。
2. 整理扫码、触觉扩展，再修复真机语音输入缺少麦克风用途说明的问题。

## 关键决策

| 决策 | 理由 |
|---|---|
| 保留应用标识和回环端口 47321 | 覆盖安装后沿用现有 WebKit 存储 |
| 不提交签名配置、构建目录和设备记录 | 每台 Mac 使用自己的团队和证书 |

## 阻碍

本阶段无阻碍。语音输入权限仍待后续提交修复。

## 建议下一步

使用 `VM_PROFILE` 单独编译性能测试版。
