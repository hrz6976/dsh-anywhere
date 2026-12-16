# 交接记录 — 161657-gpt-bounded-mobile-wasmer

## 继承背景

上一阶段见 [161652-gpt-coordinated-ios-reclaim.md](./161652-gpt-coordinated-ios-reclaim.md)。

## 本次完成

- [x] 复用 unkernel 的移动设备判断，并把 iOS 构建标记传给 Edge。iOS App 和可识别的移动浏览器使用 384 MiB 共享内存上限，桌面保持 768 MiB。

## 当前状态

涉及 `src/worker/modules/edge/memory.ts`、`src/worker/modules/edge/worker.ts`、`src/shared/ambient.d.ts`、`tsdown.config.ts`、`tests/unit/edge-memory.test.ts`。

先确认测试在旧版缺少独立内存创建逻辑时失败。移动和桌面分支 3 项通过。npm run build 通过，Chrome 和 WebKit 的 Edge、kwbox、PTC 和本地安装回归共 6 项通过。补齐声明后类型检查结果与初始基线一致。

## 关键决策

在 Chrome 和 WebKit 使用应用的环境变量，对比 768 和 384 MiB，分别连续执行 Node、npm --version、pnpm --version 和 Node。两组都成功，384 MiB 组采样最高约 207 MiB。选用候选上限中较大的值。

## 待验证与阻塞

减小的是虚拟地址空间预留，未测 iOS 真机 RSS 或 Jetsam，重负载仍有超过新上限的可能。

## 下一步

核对 iOS 其他分包的编译标记和最终回归。
