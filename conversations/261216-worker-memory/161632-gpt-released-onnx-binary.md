# 交接记录 — 161632-gpt-released-onnx-binary

## 继承背景

上一阶段见 [161631-gpt-reduced-ffmpeg-memory.md](./161631-gpt-reduced-ffmpeg-memory.md)。

## 本次完成

- [x] 模型探测未命中时延后初始化，首次会话成功后清空 wasmBinary。

## 当前状态

涉及 `src/worker/modules/onnx/runner.ts`、`tests/unit/onnx-bridge.test.ts`。

新增测试在旧版失败，更新后 onnx-bridge 4 项通过，含真实模型切换、JSON 和 NPZ 推理。类型检查仅基线问题。

## 关键决策

保留运行时和会话复用，失败时保留重试字节。桌面沿用 15 秒闲置期，移动应用沿用 0 秒，缺少按模型大小分档的实测依据。

## 待验证与阻塞

未测 WebGPU 和 iOS RSS。

## 下一步

验证 Edge 回收时序。
