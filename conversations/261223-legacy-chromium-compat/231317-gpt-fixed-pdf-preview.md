# 交接记录 — 231317 · gpt · fixed-pdf-preview

## 继承的上下文

见 `conversations/261223-legacy-chromium-compat/231316-gpt-fixed-resource-links.md`。旧内核的侧栏导航问题已经处理，PDF.js 预览还需要适配主线程和专用 Worker 中缺少的 JavaScript API。

## 本次完成的工作

- [x] 让预览组件、查看器和 PDF Worker 一起使用同一版本 PDF.js 的 legacy 构建。
- [x] 检查打包许可证和 Office 文件预览。

## 当前状态

| 文件 | 改动 |
| --- | --- |
| `patches/deepseek-harness.patch` | 调整 `ui-sidebar-documentpreview/tsdown.config.ts` 的模块解析和内嵌 Worker 路径。 |

上游 `pnpm run build:artifacts` 和本项目 `npm run build` 通过。许可证打包测试首次并行执行超时，单独重跑通过。Chrome 126、132、136 和 137 的 `previews Word`、`officePreview` 均通过。前三个版本只开了 JSPI。

## 待办

升级 PDF.js 时，检查三条 legacy 导出路径及懒加载包的许可证。

## 关键决策

沿用 PDF.js 提供的按能力补齐机制，避免在聊天启动流程加载 PDF 运行时。补丁仅更改构建配置。

## 阻塞项

无。未在旧内核上逐一验证所有 PDF 表单功能。

## 建议下一步

处理 ONNX Runtime 对 WebAssembly 异常引用的额外要求。
