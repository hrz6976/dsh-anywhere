# 交接记录 — 161647-gpt-selected-office-fonts

## 继承背景

上一阶段见 [161645-gpt-split-runtime-fonts.md](./161645-gpt-split-runtime-fonts.md)。

## 本次完成

- [x] 按文档内容加载字体，常规英文文件和简单 PDF 免 CJK。

## 当前状态

涉及 `src/worker/modules/office/document-fonts.ts`、`src/worker/modules/office/runner.ts`、`tests/unit/office-fonts.test.ts`、`tests/vm-wasm-bridges.spec.ts`。

旧版无筛选。npm run build 后 Chrome vm-wasm-bridges 通过，英文路径无独立 CJK 请求。首次 Office 集成与重建 dist 重叠而缺文件，重建后重新运行 office-fonts、office-bridge 共 5 项通过，含字体嵌入、文本和 PNG。

## 关键决策

LOK 回调同步，PDFium 先扫描字体目录。提前分块检查 OOXML、ODF 的文本和样式，保留默认中文字体。遇到旧格式、无法检查的文档、复杂 PDF 时加载完整集合。

## 待验证与阻塞

预检是启发式选择，复杂样式和非标准编码仍需更多样本。未测 iOS 真机。

## 下一步

实现不打断命令、后台任务、PTY 的空闲回收。
