# 交接记录 — 121611 · GPT · fix(mesh): isolate worker streams by port and share pending startup

## 继承的上下文

接续 7e7a1c3 和 0.3.0 分阶段方案。浏览器内运行 Harness，公网出口全局统一。组网节点有本地状态时默认自动恢复，用户明确停用优先。

## 本轮工作与决策

N3 在各自 Worker 内管理每个端口的 TCP、UDP 及 Tailscale HTTP。关闭只回收本端口，复用启动中的 Promise，UDP 首包等待通道确认。自动启动按后续用户指示覆盖旧计划。

## 当前状态与验证

先复现两个客户端首包早发。typecheck、build、mesh-ports、tailscale-client、easytier 共 14 项单测和 Chrome 组网恢复、无 JSPI 两项通过。

## 阻塞与限制

端口隔离使用 MessageChannel 和模拟流，未接真实双节点。

## 后续任务与建议下一步

在 N4 和 S3 复用独立端口。回退将恢复冲突的数字编号。
