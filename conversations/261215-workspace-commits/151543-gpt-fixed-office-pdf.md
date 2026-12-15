# 交接记录 — 151543 · GPT · 恢复 Office PDF 预览与导出

## 继承的上下文

真机报告 `dsh-office-wasm worker crashed`。原有 Worker 崩溃后调用方丢失源文件。

## 本轮工作与当前状态

- [x] 在 `src/worker/vm/ephemeral-worker.ts` 标识 Worker 崩溃，新增 `src/worker/modules/office/ream.ts` 独立入口，调整打包与 Office 端到端测试。

## 关键决策

只对支持的 PDF 转换保留输入副本。崩溃后在 Host 用 Ream 和本地中文字体重试，保留取消、大小和格式校验。普通转换错误、重算和单表请求直接报错。

## 验证结果

暂存代码类型检查通过。完整工作区的 Chrome 正常预览、注入 Worker 崩溃后的 PPT 转 PDF 及中文文本校验通过，Office 单测通过。

## 未验证项、阻塞与下一步

未在用户真机复现。Ream 排版和分页可能与 LibreOffice 不同，后续可用用户文档在手机端核对。
