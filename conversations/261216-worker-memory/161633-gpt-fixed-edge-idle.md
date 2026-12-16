# 交接记录 — 161633-gpt-fixed-edge-idle

## 继承背景

上一阶段见 [161632-gpt-released-onnx-binary.md](./161632-gpt-released-onnx-binary.md)。

## 本次完成

- [x] iOS 在当前任务队列排空后即可关闭空闲 Edge Worker，所有平台在关闭 1 秒后兜底终止。

## 当前状态

涉及 `src/worker/modules/edge/index.ts`、`tests/unit/edge-plugins.test.ts`。

旧实现未通过新增的 iOS 定时器测试。更新后 Edge 5 个测试文件共 22 项通过。

## 关键决策

保留桌面 5 秒复用、活动 PTC 和相同授权的排队复用。WebC 中 bash、coreutils 和 edge 三个原子起点为 13274、1882718、6587721，前两者合计 6574447 字节，仅占 92057880 字节的 7.1%，不引入重复的 PTC 包。

## 待验证与阻塞

未在 iOS 重载场景确认 Wasmer 堆高水位。直接把 768 MiB 上限减半可能让安装或编译提前失败。

## 下一步

检查 VM 资产引用的生命周期。
