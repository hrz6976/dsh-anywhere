# 交接记录 — 121605 · GPT · feat(mesh): resume saved networks unless manually disconnected

## 继承的上下文

接续 f8514e0 和 0.3.0 分阶段方案。浏览器内运行 Harness，公网出口全局统一。组网节点有本地状态时默认自动恢复，用户明确停用优先。

## 本轮工作与决策

自动恢复独立提交。首次检查 IndexedDB 配置或 Tailscale 身份，只存在 EasyTier 实例 ID 不触发启动。手动停止、退出持久化显式关闭，重新连接恢复。关闭状态下设置页仍能读取现有配置。

## 当前状态与验证

Chrome 用例原先返回 false。改动后已有状态自动启动、手动关闭重载、重连再重载、无 JSPI、空白启动两项场景通过。npm run typecheck 和 build 通过。

## 阻塞与限制

EasyTier 使用本地回环测试配置。Tailscale 测试替换 Worker 以验证创建，不连接真实控制面。历史版本停止时直接删除标记，无法区分旧停用和从未配置，按用户要求优先恢复已有状态。

## 后续任务与建议下一步

后续 N3 在两个现有 Worker 按端口隔离连接，复用并发启动。
