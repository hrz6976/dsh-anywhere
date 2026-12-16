# 交接记录 — 161703-gpt-documented-worker-memory

## 继承背景

上一阶段见 [161701-gpt-cached-office-metadata.md](./161701-gpt-cached-office-metadata.md)。

## 本次完成

- [x] 更新 README 中的 Linux 空闲停机时间、临时数据保留范围、iOS 空闲回收和分包开销，完成三批改动的独立快照验证。

## 当前状态

涉及 `README.md`。

从 fa61664 导出项目源码和预构建，复用本机 node_modules 和已打补丁的 vendor，独立运行 npm run typecheck、npm run build 和 npm run test:unit -- --maxWorkers=3，38 个文件 159 项全通过。工作区 prebuilds:check、两个 Go Wasm 测试、4 个 iOS Worker 构建通过。工作区排除原有未跟踪远程测试后 162 项通过。Chrome 和 WebKit 中 Edge、VM、Office、FFmpeg 等选定场景合计 14 项通过，2 项仅限 Chrome 的测试在 WebKit 跳过。新端口 WebKit 复测通过，Chrome 离线重算通过。

## 关键决策

Office 采用同步回调之前的文档预扫描，复杂 PDF 和旧格式保守加载。保留 Linux 完整字体包，分件合计 49.39 MiB。Edge 的 bash 与 coreutils 合计约 6.27 MiB，约占 7.1%，保留一个 WebC。ONNX 桌面保持 15 秒、iOS 保持立即回收。SSH 连接关闭已会销毁其 Worker。

## 待验证与阻塞

当前工作区的 tests/unit/remote-transport.test.ts 引用已缺失模块并产生 4 个初始类型错误，未改动该文件。未测 iOS 真机 RSS、Jetsam 或真实远程网络吞吐。虚拟地址空间上限和 Go 软限制不能用作实际物理内存节省值。

## 下一步

如需量化设备收益，可按 ios/Profiling.md 在真机对比相同 Office 和 FFmpeg 工作负载，关注大文档、高并发和大 npm 安装。

## 提交与交接记录

| 提交 | 范围 |
| --- | --- |
| `be00e23` | [Office 流式解包及恢复路径](./161629-gpt-reduced-office-buffers.md) |
| `c0a7741` | [FFmpeg 编译、字体与输入输出缓冲](./161631-gpt-reduced-ffmpeg-memory.md) |
| `20f2651` | [ONNX 初始化字节释放](./161632-gpt-released-onnx-binary.md) |
| `72f4609` | [Edge 空闲回收和终止超时](./161633-gpt-fixed-edge-idle.md) |
| `591cfb6` | [释放 VM 启动资源引用](./161633-gpt-released-vm-blobs.md) |
| `6d37f72` | [隔离来宾系统字体配置](./161635-gpt-isolated-office-fontconfig.md) |
| `7dd4e22` | [Go GC 和软限制](./161637-gpt-tuned-go-gc.md) |
| `50fded2` | [Tailscale 注销与重置](./161638-gpt-released-tailscale-worker.md) |
| `52d0452` | [Office 分包和流式编译](./161642-gpt-split-office-runtime.md) |
| `ddc4460` | [字体拆包及按需读取](./161645-gpt-split-runtime-fonts.md) |
| `372a118` | [Office 文档字体预检测](./161647-gpt-selected-office-fonts.md) |
| `4ff66fa` | [VM 空闲停机](./161651-gpt-stopped-idle-vm.md) |
| `9572cbd` | [iOS 重任务前回收](./161652-gpt-coordinated-ios-reclaim.md) |
| `9bb17df` | [移动端 Wasmer 上限](./161657-gpt-bounded-mobile-wasmer.md) |
| `711d940` | [iOS 构建标记](./161658-gpt-fixed-ios-asset-cache.md) |
| `fa61664` | [Office 元数据和离线能力探测](./161701-gpt-cached-office-metadata.md) |
