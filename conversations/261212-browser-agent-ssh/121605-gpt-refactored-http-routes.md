# 交接记录 — 121605 · GPT · refactor(net): centralize browser proxy origins and VM HTTP routes

## 继承的上下文

接续 cc70081 和 0.3.0 分阶段方案。浏览器内运行 Harness，公网出口全局统一。组网节点有本地状态时默认自动恢复，用户明确停用优先。

## 本轮工作与决策

N1 让两个 HTTP 实现引用同一组精确来源，VM 的 npm 和 PyPI 映射也只在 src/worker/net/http-routes.ts 维护。保持上游端口语义，不增加设置。

## 当前状态与验证

先写表驱动用例，初跑缺少模块，新增模块后连同 Wisp、Tailscale 测试共 19 项通过。typecheck 和打包通过。

## 阻塞与限制

本步保留现有网络行为，尚未修正代理不可用的回退和模型业务层重试。

## 后续任务与建议下一步

N2 合并 Host HTTP 选路并限制重发，按接收方统计请求次数。
