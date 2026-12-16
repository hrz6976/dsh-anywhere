# 交接记录 — 161652-gpt-coordinated-ios-reclaim

## 继承背景

上一阶段见 [161651-gpt-stopped-idle-vm.md](./161651-gpt-stopped-idle-vm.md)。

## 本次完成

- [x] iOS 执行转换、渲染和 FFmpeg 前关掉空闲 Edge，等待空闲 Linux 内核释放。

## 当前状态

涉及 `src/worker/modules/edge/index.ts`、`src/worker/modules/ffmpeg/index.ts`、`src/worker/modules/office/index.ts`、`src/worker/vm/boot.ts`、`tests/unit/vm-lifecycle.test.ts`。

新回收用例原版失败。VM、Edge、FFmpeg 三组共 18 项通过。类型检查只有基线问题。

## 关键决策

沿用 VM 的同一套进程和同步检查。发现能力查询、活动 PTY、调用中的 Linux 不触发内核停止，独立 PTC 不属于空闲池。

## 待验证与阻塞

iOS 分支用模拟标志和 Worker 测试，尚未在真机测 JetSam。

## 下一步

执行整体验证，并实测更小的 Wasmer 上限。
