# 交接记录 — 161631-gpt-reduced-ffmpeg-memory

## 继承背景

上一阶段见 [161629-gpt-reduced-office-buffers.md](./161629-gpt-reduced-office-buffers.md)。

## 本次完成

- [x] HTTP 流式编译，按滤镜选择字体，清除未修改的输入，按块收集标准输出。

## 当前状态

涉及 `src/worker/modules/ffmpeg/commands.ts`、`src/worker/modules/ffmpeg/runner.ts`、`src/worker/vm/fetch-progress.ts`、`tests/unit/ffmpeg-memory.test.ts`。

两个新增测试先失败，修复后与 ffmpeg-bridge 共 7 项通过。类型检查只有基线 4 项。

## 关键决策

Worker 独占请求的文件数组，写入 MEMFS 后释放数组中的引用。保留时间戳改变的覆盖文件。字幕选择字族，drawtext 选择单个字体。

## 待验证与阻塞

未在 iOS 真机上测峰值，复杂字幕需结合实际样例复核。

## 下一步

验证 ONNX 成功初始化后清理二进制数据。
