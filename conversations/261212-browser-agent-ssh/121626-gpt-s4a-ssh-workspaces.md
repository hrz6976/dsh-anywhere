# 交接记录 — 121626 · GPT · refactor(ssh): bind standard SSH workspaces and retire remote DSH mode

## 继承的上下文

接续 e6dc825 和 0.3.0 分阶段方案。浏览器内运行 Harness，公网出口全局统一。组网节点有本地状态时默认自动恢复，用户明确停用优先。

## 本轮工作与决策

S4a 浏览器始终运行自己的 Harness，删除整页切换、启动远端服务、HTTP 会话、WebSocket 转发与旧测试，SSH 设置改为全局出口或显式私网。会话键保存目标、指纹、账号及真实目录，变更时停止。测试服务只接受 SSH 会话和固定命令。

## 当前状态与验证

先写回归，旧远端标记及目录绑定 2 项均失败。修复后 Chrome 三项通过，含旧标记、目录列表、地址变更拒绝及设置。曾在整理插件代码时漏掉 browser 声明，设置测试检出并修复。npm run typecheck、build、6 项相关单测和 go test -race ./... 通过。

## 阻塞与限制

本步只提供绑定 API，旧 SSH Wasm 内部仍有未暴露的 HTTP 桥，待下一次 Go 构建时移除。旧主机条目不迁移。

## 后续任务与建议下一步

S4b 接入受确认的工具和 SSH UI。回退会恢复远端 DSH 入口。
