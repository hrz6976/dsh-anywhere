# 交接记录 — GPT · 复用 Edge.js 运行时

## 继承的上下文

见 [串行执行插件管理命令](151737-gpt-fixed-profile-pnpm.md)。串行执行避免了多个 profile 命令重叠，但逐条重建会反复解压约 88 MiB 的 WebC 包。

## 本轮工作与当前状态

- [x] 在 `src/worker/modules/edge/index.ts`、`protocol.ts` 和 `worker.ts` 中保留至多一个空闲 Worker，复用 Wasmer 与已加载的包。每次启动新沙箱、进程和输入流。
- [x] 通过 `tests/unit/edge-plugins.test.ts` 和 `tests/e2e.spec.ts` 验证空闲回收、权限变化、离线重用及临时文件、环境变量和标准输入的隔离。

## 关键决策

复用范围取决于 kwbox 模式和目录授权。空闲 5 秒或切换授权时关闭旧运行时，命令被取消或 Worker 崩溃后直接丢弃。并发的 Linux 管道和长期 PTC 会话仍独立运行。

## 验证结果

上一版运行复用测试时创建了两个 Worker。暂存版本通过 21 项 Edge 单测和类型检查，重建的 Host 与 Edge Worker 均和装到 iPhone Air 的 Build 11 逐字节一致。该版本通过 134 项仓库单测、12 项 Chrome 和 WebKit 集成测试、模拟器 18 条压力命令及 8 轮插件安装、编辑和卸载。

模拟器独立对照中，连续 8 次安装或卸载从 18.5 秒缩短至 10.7 秒，运行时加载次数从 8 降到 1。跳过首条后，命令期间 WebContent 的 RSS 极差中位数从 173 MiB 降至 115 MiB，全程采样峰值从 1529 MiB 升至 1634 MiB。

## 未验证项与下一步

真机已确认版本和启动状态。模拟器 RSS 无法确定真机的内存限制，仍需用用户实际插件观察安装、更新时的 WebContent 内存及异常日志。
