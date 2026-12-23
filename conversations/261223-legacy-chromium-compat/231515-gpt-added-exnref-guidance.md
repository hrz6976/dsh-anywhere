# Chromium 启动检测提示可选的 exnref

## 继承的上下文

沿用 `231319-gpt-complete-browser-compat.md` 的「仅聊天」选择和 `231459-gpt-fixed-edge-exceptions.md` 的单开关 PTC 支持。Edge.js 离线复测见 `../261223-edge-downloads/231505-gpt-fixed-offline-edge.md`。本次用户要求在启动检测中提示开启 exnref，并用默认设置打开 Chrome 126 方便手测。

## 本次完成的工作

- [x] 启动页与 ONNX Runtime 共用 Wasm exnref 探测。Chromium 126–136 缺少 JSPI 和 exnref 时，提供两项设置的中英文说明与可复制的 Chrome 或 Edge 地址。
- [x] 仅缺 exnref 时允许直接启动，顶部提示可展开或选择「不再提示」。已选「仅聊天」时保持安静。清除应用数据会重置提示偏好。
- [x] 更新 README 和兼容性测试。在独立的 Chrome 126.0.6478.182 配置中打开 `http://127.0.0.1:4173/`，未设置实验参数。保留预览服务和手测窗口。

## 关键决策

Chrome 126 需要单独打开 JSPI 才能运行沙箱和 PTC。打开 Experimental WebAssembly 可以启用 exnref，也会同时启用其他实验功能，因此明确标为可选。没有 exnref 时 ONNX Runtime 仍可用 Asyncify。

## 当前状态

使用隔离副本验证本次提交，类型检查、构建、177 项单测、7 项 Cloudflare 测试和 Chrome、WebKit 共 17 项兼容性及聊天测试通过。保留工作区中独立的 OCR 改动，仅将 README 里与兼容性有关的段落纳入提交。

在独立的 Chrome 126 和 132 测试配置里，从默认设置开始，逐次使用指引中的地址启用 JSPI 和 Experimental WebAssembly，重启后分别验证弹窗、轻提示和不再提示。两版本在 4173 端口通过 4 项聊天和 PTC 测试。模型回复来自测试桩，程序执行和文件权限检查在真实浏览器内完成。

## 待办与阻塞

无阻塞。Edge 地址及剪贴板拒绝路径通过模拟测试，未实机操作 Edge。

## 建议下一步

如需复测提示，在新的 Chrome 126 配置中从默认状态开始，分别确认仅开启 JSPI 和同时开启两项设置的效果。
