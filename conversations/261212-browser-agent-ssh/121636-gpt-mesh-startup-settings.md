# 交接记录 — 121636 · GPT · feat(settings): keep auto-connect opt-outs across manual mesh sessions

## 继承的上下文

接续 e995cf6 和 0.3.0 分阶段方案。浏览器内运行 Harness，公网出口全局统一。组网节点有本地状态时默认自动恢复，用户明确停用优先。

## 本轮工作与决策

为每个组网节点提供独立的自动连接开关。首次启动有保存配置或节点身份时默认恢复，空配置不启动。手动断开会关闭下次恢复，主动重连可以恢复。明确拨到关闭后保存 disabled，手动重连仍保持关闭，直至重新打开开关。修正旧的 Wisp 回退说明，README 补 Chat 和 SSH 流程。

## 当前状态与验证

先加入开关默认值、显式关闭后手动重连再刷新、无旧回退文案等断言。npm run build 和 tests/tailscale-remote.spec.ts 全部 5 项 Chrome 通过。EasyTier 加载真实 Wasm，Tailscale 启动计数使用模拟 Worker。

## 阻塞与限制

旧版本若只清除了启动标记而留下状态，无法还原用户当时意图。这种情况按有状态默认恢复。

## 后续任务与建议下一步

继续 N5。
