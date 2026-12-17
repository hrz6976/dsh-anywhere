# 交接记录 — 171209 · gpt · connected-runtime-progress

## 已有决定

延续前两次提交的界面和终端进度。直接运行 ffprobe、soffice、onnx-run 时跳过了 dsh-get，需要覆盖独立 Worker 的按需下载。

## 已完成

- [x] 为独立 Worker 转发结构化字节进度，在下载结束、出错或 Worker 被终止时清理界面。字体下载根据实际选择的文件数决定何时能显示百分比。

## 当前状态

改动前 Chrome 运行 ffprobe -version 时未显示下载。改动后 Chrome 覆盖 503 失败清理和重试成功，单测验证同一 Worker 的第二次调用不重复报告。构建及排除既有未跟踪测试的类型检查、167 项单测通过。Chrome 进度测试 3 项、Chrome 和 WebKit 的运行时回归测试 4 项共 7 项端到端测试通过。

## 待办

功能已完成，当前为本地提交。

## 关键决策

同一进度跟踪器分开报告终端字符串和界面字节数。独立 Worker 的下载按任务清理，跳过缓存加载时不重复显示。

## 阻碍与未验证项

完整类型检查在本地既有未跟踪的 tests/unit/remote-transport.test.ts 中有 4 个导入错误，验证时仅排除此文件。WebKit 验证工具运行，进度展示与布局在 Chrome 验证。未测 iOS 真机。

## 建议下一步

功能已完成，当前为本地提交。
