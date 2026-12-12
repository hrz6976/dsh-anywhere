# 交接记录 — 121631 · GPT · feat(agent): run approved SSH commands in a session-bound workspace

## 继承的上下文

接续 62db901 和 0.3.0 分阶段方案。浏览器内运行 Harness，公网出口全局统一。组网节点有本地状态时默认自动恢复，用户明确停用优先。

## 本轮工作与决策

S4b 新增 SSH Agent 预设，与标准 Agent 分离。首轮前或从 Chat 草稿选择，输入栏选择远端目录。模型通过 ssh_exec 逐条请求许可，显示账号、地址、目录和命令。审批后复查身份，目录切换失败立即退出。取消通过该次调用的 MessagePort 关闭连接。文件列表和 Git Diff 复用相同绑定。

## 当前状态与验证

先补预设、选择器和写入测试，分别观察到入口缺失和读不回文件。npm run typecheck、build、上游补丁反向检查通过。Chrome 3 项通过，覆盖默认 Chat、取消 SSH 草稿后新建标准任务、真实 SSH 协议与本地 Wisp 两个夹具。允许写入后远端读回 changed，拒绝写入后 Diff 仍为 changed，另一台为 original，本地为 local。刷新保留绑定，无 Linux 与组网请求。

## 阻塞与限制

模型和 SSH 命令集由夹具提供。SSH 按账号权限运行，每次执行会重连，连接关闭不能保证远程后台进程退出。当前未接入自动项目指令发现、SSH 文件附件同步。

## 后续任务与建议下一步

S4c 补独立终端与 PTY，再细化目录浏览。
