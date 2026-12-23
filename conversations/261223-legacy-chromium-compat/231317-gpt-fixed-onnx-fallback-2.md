# 交接记录 — 231317 · gpt · fixed-onnx-fallback-2

## 继承的上下文

见 `conversations/261223-legacy-chromium-compat/231317-gpt-fixed-pdf-preview.md`。在 Chrome 126 和 132 上单独启用 JSPI 后，ONNX Runtime 的 JSPI 版仍因缺少 `exnref` 而无法编译。

## 本次完成的工作

- [x] 用 `WebAssembly.validate` 检测异常引用，缺少时选择现有 ONNX Runtime 包的 Asyncify 实现。
- [x] 对齐按需下载、预取和推理所用的 Wasm 二进制与 JavaScript 绑定。
- [x] 增加降级后运行加法模型的回归测试，并更新 VM 生命周期测试夹具。

## 当前状态

| 文件 | 改动 |
| --- | --- |
| `src/worker/modules/onnx/{runner,variant}.ts` | 探测能力并加载相应运行时。 |
| `src/shared/protocol.ts`、`src/worker/vm/boot.ts` | 打包清单提供两套 URL 和大小，运行时只下载选中的文件。 |
| `scripts/pack-dist.ts`、`scripts/link-dist-assets.mjs`、`.github/workflows/ci.yml` | 打包和恢复两个版本的资源。 |
| `tests/unit/onnx-compatibility.test.ts`、`tests/unit/vm-lifecycle.test.ts` | 验证 Asyncify 推理和新清单结构。 |

隔离副本在构建完成后通过 ONNX、VM 和 EasyTier 的 21 项单测。Chrome 126、132、136 和 137 的文件转换端到端测试均得到预期张量 `[2, 4, 6]`。

## 待办

升级 ONNX Runtime 时检查 npm 包中两种 Wasm 的导出名与构建依赖。

## 关键决策

用户只需为本地沙箱启用 JSPI。无需另开异常引用实验选项。此提交保留仓库原有模型接口，排除工作区中另行开发的 OCR 元数据功能。

## 阻塞项

无。未单独比较两种构建的 GPU 性能。

## 建议下一步

统一 EasyTier 和启动引导使用的 JSPI API 探测。
