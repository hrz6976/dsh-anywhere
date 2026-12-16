# 交接记录 — 161629-gpt-reduced-office-buffers

## 继承背景

用户要求评估并依次执行 Worker 内存优化，按独立行为提交。现有网络插件及子模块改动保留。

## 本次完成

- [x] 统一 tar 读取器，过滤 PDF 恢复字体，编译后释放归档再读字体，复用单独分配的数据缓冲。

## 当前状态

涉及 `src/worker/modules/office/index.ts`、`src/worker/modules/office/runner.ts`、`src/worker/vm/tar-gz.ts`、`tests/unit/tar-gz.test.ts`。

跨块过滤测试在旧实现失败。tar-gz 和 office-bridge 共 4 项通过，含真实中文排版与表格重算。类型检查仅有基线 remote-transport.test.ts 四项。

## 关键决策

跳过未选条目的内容与对齐区，保持字体摘要校验。

## 待验证与阻塞

未测 iOS RSS。字体回调同步，拆包时须保留字形覆盖。

## 下一步

在 FFmpeg 复用过滤器并切换到流式编译。
