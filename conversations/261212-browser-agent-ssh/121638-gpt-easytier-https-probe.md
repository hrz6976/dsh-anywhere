# 交接记录 — 121638 · GPT · test(net): verify standalone Go HTTPS over the EasyTier socket adapter

## 继承的上下文

接续 18ca4ee 和 0.3.0 分阶段方案。浏览器内运行 Harness，公网出口全局统一。组网节点有本地状态时默认自动恢复，用户明确停用优先。

## 本轮工作与决策

N5 独立验证。Epoxy 的公开入口要求 Wisp 传输，直接给它 TCP 流需要额外的协议和流控实现。选择复用已有 Go 拨号桥、net/http 和与 Tailscale 相同版本的 Mozilla 根证书包。只编译实验指定的文件，跳过 SSH 入口。测试使用项目的 createEasyTierNetBackend，替换其下层 netDialTcp 为本机 TLS 服务。未在发布物加入此模块，界面仍如实报告 EasyTier HTTP 不可用。

## 当前状态与验证

先写 tests/mesh-http-probe.mjs 并确认缺少实现。仓库根目录用 Node 24、Go 1.27.4、OpenSSL 运行 node tests/mesh-http-probe.mjs。通过非空根池、拒绝未知证书与错误主机名、测试 CA 下 IP SAN、指定请求头、分块 SSE、取消后服务端观察到断开和中途断线无重发。独立 Wasm gzip 3011421 字节，结束时线性内存 9437184 字节，不含 JS 堆，非峰值。

## 阻塞与限制

现有环境未提供经授权的真实 EasyTier 对端及公网出口。实验把私网 IP 映射到本机，不证明真实路由或公网连通性。测试自签名 CA 只加入测试证书池。未开放浏览器 HTTP 出口，未接 Wisp 回退。

## 后续任务与建议下一步

按计划 D 的验收要求，下一步在受控的两个 EasyTier 节点上分别实测无出口私网 IP 和开启出口后的公网 HTTPS，并验证 DNS 路径。完成后才能按需发布独立 Wasm 并接入统一 HTTP 路由。
