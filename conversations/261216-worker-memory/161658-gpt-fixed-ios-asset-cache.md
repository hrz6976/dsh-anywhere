# 交接记录 — 161658-gpt-fixed-ios-asset-cache

## 继承背景

上一阶段见 [161657-gpt-bounded-mobile-wasmer.md](./161657-gpt-bounded-mobile-wasmer.md)。

## 本次完成

- [x] Office 和 FFmpeg 子 Worker 与 Host、Edge 同步使用 iOS 构建标记，避免把应用自带的资源再次写入 Cache Storage。

## 当前状态

涉及 `tests/unit/ios-worker-build.test.ts`、`tsdown.config.ts`。

测试首先复现 office-worker 缺少 __DSH_IOS__。修复后 4 项通过。以 DSH_IOS=1 在临时目录实际构建四个 Worker，检查产物不含未解析标记，Office 和 FFmpeg 无 caches.open 调用，Edge 最大值为 384 × 16 页。类型检查与基线一致。

## 关键决策

在打包入口注入既有 define，沿用 runtimeAsset 中的 iOS 分支。

## 待验证与阻塞

未构建 Xcode 应用，未在 iOS 设备测量。

## 下一步

让 Office 的元数据读取也使用运行时资源缓存，核对离线行为。
