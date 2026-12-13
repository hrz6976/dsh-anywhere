# 交接记录 — 131913 · GPT · unified-ssh-permissions

## 继承的上下文

用户明确要求 SSH 使用现有会话权限，不需要额外授权。此前尝试的独立授权面板和会话审批队列已撤回，没有推送。

## 本阶段工作

- [x] 用浏览器测试复现 SSH 下缺少会话权限选择器，恢复原生入口。删除逐条审批及相关提示。
- [x] 按当前会话的 sandboxPolicy 解析每个 SSH 工具调用。在 SSH 已验证的远程目录中运行，保留账号、指纹和目录复核、取消和主机首次信任。
- [x] 用本地 SSH 模拟服务测试三档权限切换，用 Linux 和 macOS 实际检查文件写入。将中断恢复测试改为中断执行中的 SSH 任务。

## 当前状态

| 文件 | 改动 |
| --- | --- |
| patches/deepseek-harness.patch | 恢复 SSH 会话的原生权限按钮，保留聊天与计划控件原有可见性 |
| plugins/browser-workspace/src/index.ts、src/shared/ssh-workspace.ts | 调用时读取会话策略，在已核实远端目录应用写入限制 |
| src/page/{bootstrap,ssh}.ts、src/page/ssh-approval.ts | 移除单独的命令授权，保留连接复核和取消 |
| go/remote-core/cmd/mock-remote-host/main.go、tests/e2e.spec.ts、README.md | 验证、模拟 SSH 服务及使用说明 |

上游客户端编译打包、独立索引应用补丁、npm run build、npm run typecheck、Go remote-core 测试通过。Chrome 的 8 项相关用例均通过。第一次并行回归中，模拟服务把标准输入结束误判为连接关闭。修正后单独复测了中断恢复、放弃和取消。Linux VM 验证工作区内写入、切换目录、重定向、符号链接及缺少运行器时的拒绝。macOS 本机临时目录验证三档文件权限。

## 后续任务

1. 缩短窄屏下的工作区按钮，避免整行控件换行。
2. 推送后检查 CI。

## 关键决策

不创建第二份授权状态。受限模式在远端用 bwrap 或 sandbox-exec 执行，目录由 SSH 连接确定。浏览器内部的工作区占位路径和本地额外写权限不会传到远端。完全权限直接以远程账号运行。用户手动打开的终端保持原样。

## 阻碍

没有访问用户实际服务器。受限模式要求远端可运行相应工具，无法执行限制时返回错误，不自动放宽权限。

## 建议下一步

上线后检查实际服务器是否支持相应的沙箱运行器。
