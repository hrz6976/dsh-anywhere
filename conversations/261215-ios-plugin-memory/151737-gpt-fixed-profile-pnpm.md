# 交接记录 — GPT · 串行执行插件管理命令

## 继承的上下文

见 [省去本地仓库查询](151736-gpt-fixed-local-registry.md)。iOS 模拟器上旧实现同时查询三次仓库时出现过 WebAssembly 异常，页面仍可用。该异常本身不足以确认真机发生了内存耗尽。

## 本轮工作与当前状态

- [x] 在 `src/worker/modules/edge/index.ts` 中将 Web profile 的 pnpm 查询和写操作排队。轮到命令执行时再创建 Worker、连接网络，完成链接处理并释放挂载后再启动下一条。
- [x] 在 `tests/unit/edge-plugins.test.ts` 覆盖线程配置、排队时取消、Worker 崩溃以及后续命令继续执行。

## 关键决策与验证

profile 的磁盘请求都经过同一 Host，因此默认给该路径的 pnpm 设置 `UV_THREADPOOL_SIZE=1`，保留调用者的显式配置。Linux 命令和 PTC 会话可继续并行。失败的写操作不会自动重试。

在独立源码快照中，新增的两项测试在上一版都失败。加入本次改动后，5 个 Edge 测试文件共 21 项测试和 TypeScript 检查通过。快照中的两份改动已逐字节对照暂存区。

## 未验证项与下一步

本步仍会逐条加载 Edge.js。下一步应验证相同权限的连续命令能复用 Wasmer，并确认不同沙箱不共享临时文件和标准输入。
