# Edge.js 预取与首次下载进度

## 继承的上下文

Chrome 126 运行 PTC 时遇到 Wasm 编译错误，同时发现 `dsh-get` 清单缺少 Edge.js。浏览器兼容性另见 `conversations/261223-legacy-chromium-compat/`。

## 本次完成的工作

- [x] 在 `scripts/pack-dist.ts` 将 Edge.js 注册到 `prefetch`，让 `dsh-get edge` 和 `dsh-get all` 预取相同的 WebC。列表展示主机运行时的大小。
- [x] 在 `src/worker/modules/edge/` 按压缩包字节上报下载进度。成功、失败或宿主强制终止时清理进度，保留 PTC 的标准流协议。
- [x] 更新 README、端到端用例和 Worker 取消用例。

## 当前状态

修改前，清单断言和 PTC 进度条断言均失败。修改后 `npm run build`、类型检查和 177 项单测通过。类型检查和单测均排除了工作区已有且引用缺失模块的未跟踪文件 `tests/unit/remote-transport.test.ts`。本机 Chrome 的预取、PTC、离线复用、跨源 CDN 共 4 项测试通过。Chrome 126 同时启用 JSPI 和 exnref 也通过了预取、进度和 PTC 用例。

## 关键决策

沿用现有 Service Worker 的按内容寻址缓存，避免给 Edge.js 建立第二份缓存。首次加载仍按需执行。

## 待办与阻塞

只开启 JSPI 的 Chrome 126 已经能看到进度，编译原始 Edge.js 模块仍会失败。该问题独立于下载流程。

## 建议下一步

用原始源码重新编译 Edge.js，以仅开启 JSPI 的 Chrome 126 重跑 PTC 和 Node.js。
