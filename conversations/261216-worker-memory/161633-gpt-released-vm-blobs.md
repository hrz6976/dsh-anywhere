# 交接记录 — 161633-gpt-released-vm-blobs

## 继承背景

上一阶段见 [161633-gpt-fixed-edge-idle.md](./161633-gpt-fixed-edge-idle.md)。

## 本次完成

- [x] 仅在下载期间共享 assetLoad，成功和失败后都释放 Promise。

## 当前状态

涉及 `src/worker/vm/boot.ts`、`tests/unit/vm-lifecycle.test.ts`。

vm-lifecycle 在旧版失败，新版通过，确认并发复用和完成后重新读取。

## 关键决策

单独预下载后也释放引用。下一次可使用 Cache Storage，挂载期的 Alpine 对象 URL 仍由内核退出时回收。

## 待验证与阻塞

尚未测 Safari 的实际 Blob 内存。

## 下一步

核对 Office 读取器对 guest 预构建校验的影响。
