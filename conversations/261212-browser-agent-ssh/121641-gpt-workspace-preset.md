# 交接记录 — 121641 · GPT · fix(agent): retain a blank task preset when choosing its workspace

## 继承的上下文

接续 79636d2 和 0.3.0 分阶段方案。浏览器内运行 Harness，公网出口全局统一。组网节点有本地状态时默认自动恢复，用户明确停用优先。

## 本轮工作与决策

S2 与 S4 回归。选择当前目录时只收起选择器，换目录时把现有预设传给上游已有的 openWorkspace 选项。此前重复选择会用默认 Chat 重新组合空白会话，权限按钮随后消失。增加 Chat 到 SSH 草稿、首次校验指纹、模型工具清单隔离、停止后断开 Worker 的验收。

## 当前状态与验证

原 gitPermissions 收到 unknown tool bash，permissions 未发生预期写入。补充模式和权限断言，重编 UI 和 npm run build 后这两项以及配置热更新、Shell、SSH 编辑与取消共 6 项 Chrome 通过。typecheck、prebuilds:check、Go 两模块竞态测试通过。补丁反向校验通过，使用临时索引在固定子模块 HEAD 正向应用，工作树与应用结果无差异。

## 阻塞与限制

取消测试验证浏览器端关闭专属 Worker，不保证远程进程全部退出。

## 后续任务与建议下一步

完成 SSH 跨出口连接隔离回归。回退本提交会恢复重新选目录后切回 Chat 的问题。
