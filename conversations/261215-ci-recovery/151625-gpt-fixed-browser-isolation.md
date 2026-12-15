# 交接记录 — 151625 · GPT · 修复跨源隔离环境下的浏览器测试

## 继承的上下文

提交 `2cc094e` 为 Edge.js 启用了跨源隔离。CI 运行 `49491642009` 的 Chrome 和 WebKit 仍有测试依赖旧环境。

## 改动与验证

- [x] `tests/vm-wasm-bridges.spec.ts` 在冷启动时检查跨源隔离和共享内存，同时验证 Python、FFmpeg 和 Office 按需加载并可用。
- [x] `tests/tailscale-remote.spec.ts` 给模拟 Worker 响应加上本地服务器使用的 `ISOLATION_HEADERS`，继续隔离真实的 Tailscale 控制服务。
- [x] 本地先复现三个失败，再关闭重试运行同一组 Playwright 测试，Chrome 两项和 WebKit 一项全部通过。类型检查和七项 Cloudflare 测试通过。

## 关键决策

保持应用的跨源隔离策略，测试替身与静态服务共用响应头。保留自动启动、手动停止和重新连接的断言。

## 待办与阻塞

浏览器修复没有本地阻塞。另需修正 CI 中加载 Harness 源码的单元测试环境，然后检查全部浏览器分片和部署。
