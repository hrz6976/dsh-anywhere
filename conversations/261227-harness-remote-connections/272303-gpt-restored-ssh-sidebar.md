# 交接记录 — 恢复 SSH 工作区右侧栏

## 已有背景

[文件访问](272303-gpt-added-ssh-files.md) 和 [断线处理](271950-gpt-fixed-terminal-disconnect.md) 提供已有基础。浏览器补丁曾隐藏整个 SSH 右侧栏和会话顶部入口。

## 本阶段工作

- [x] 恢复上游右侧栏、文件浏览和预览，在路径标签与复制菜单展示远程路径。
- [x] 将上游用户终端接入 SSH PTY，删除弹窗中的重复终端和文件浏览器，移除单独分发的 xterm 资源。保留远程 Git Diff。
- [x] 更新回环 SSH 测试服务、浏览器用例及 README。

## 当前状态

`plugins/linux-runtime/src/subprocess.ts` 按会话选择终端。`src/worker/ssh-tool.ts` 及 `src/page/ssh.ts` 传递终端数据并处理断线。Chrome 和 WebKit 均通过侧栏启动 SSH 终端的测试。Chrome 还验证了远程预览、复制路径、收起重开、断线和主机删除。上游类型检查、浏览器构建和 Go 测试通过。

## 待验证项

本次使用回环 SSH 测试服务，未连接生产服务器。

## 关键决策

文件和终端入口随右侧栏一起启用，避免可点击入口错误落到本地 Linux。用户终端沿用远端账号的 shell，Agent 可用工具和权限保持原样。

## 阻碍

无。

## 建议下一步

恢复 SSH 子代理侧开按钮，验证完整会话和并排查看两条路径。
