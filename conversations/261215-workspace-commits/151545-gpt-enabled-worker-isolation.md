# 交接记录 — 151545 · GPT · 启用 Worker 跨源隔离

## 继承的上下文

共享 WebAssembly 内存需要跨源隔离，入口页、嵌套 Worker、更新后的 PWA 与本地登录回调需要一致的响应头。

## 本轮工作与当前状态

- [x] 为 `scripts/serve.mjs`、Cloudflare 静态响应头和回调、`ios/server.go` 添加 COOP 与 COEP，并覆盖静态文件、离线安装和更新用例。

## 关键决策

本地服务和回调复用 `ISOLATION_HEADERS`。保留 iOS 的会话校验及禁止嵌入策略。

## 验证结果

暂存源码类型检查、Go 竞态测试、Cloudflare 测试均通过。Chrome 与 WebKit 的 PWA 更新和离线资源用例在当前工作区通过。

## 未验证项、阻塞与下一步

未部署到线上。部署时可核对真实域名下的 `crossOriginIsolated` 和登录回调响应头。
