# 交接记录 — 151548 · GPT · 让 Edge.js 与 Linux 共用网络设置

## 继承的上下文

用户要求 Node 和包管理器使用 Linux 的网络出口，并明确要求保留系统 DNS。Clash 的 Fake-IP 属于本机环境。

## 本轮工作与当前状态

- [x] 提取 `src/worker/vm/guest-network.ts` 和 `network-host.ts`，在 `src/worker/modules/edge/network.ts` 连接 WASIX TCP、名称解析和已有路由。新增不返回 CORS 头的测试仓库及对应回归。

## 关键决策

内置 Wisp 用中继所在系统的 DNS，npm 域名没有特殊处理。保留私网、保留地址过滤和不可用出口的拒绝逻辑。PTC 保持离线。

## 验证结果

暂存版本通过类型检查与 16 项网络测试。完整 Web 构建、132 项单元测试、7 项 Cloudflare 测试和 iOS Go 竞态检查通过。Chrome 和 WebKit 均通过中继测试仓库上的 fetch、npm、pnpm、npx 测试。

## 未验证项、阻塞与下一步

未登录真实的 Tailscale 和 EasyTier 网络。Clash 返回的保留地址仍会被拦截，公网安装应在系统 DNS 给出公网地址的环境中复测。
