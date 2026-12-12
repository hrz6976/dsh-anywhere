# 交接记录 — 121633 · GPT · feat(ssh): connect an on-demand xterm to the pinned remote PTY

## 继承的上下文

接续 8903391 和 0.3.0 分阶段方案。浏览器内运行 Harness，公网出口全局统一。组网节点有本地状态时默认自动恢复，用户明确停用优先。

## 本轮工作与决策

S4c 在选定 SSH 目录打开交互终端，复查主机、目录和指纹。终端独占连接与消息端口，关闭即结束，支持键盘输入、窗口尺寸和输出。复用上游 xterm 和 FitAddon，排除在预缓存之外。移除旧远端 DSH 的 HTTP、WebSocket 通道与依赖。SSH 压缩包从 3432975 减至 2108560 字节。

## 当前状态与验证

先在 Go 测试增加 PTY 与窗口变化，初次编译缺 Terminal。竞态检查发现两个 goroutine 同写缓冲区，改用 PTY 合并输出后两个 Go 模块 go test -race ./... 通过。先加 Chrome 回显断言，构建后实测打开前无 xterm 请求，PTY-ready 和 hello 均显示，断开后销毁。typecheck、prebuilds:check、build 通过，Go 1.27.4 重建 SSH。

## 阻塞与限制

夹具提供 PTY 回显，未执行真实远程交互 Shell。终端需要对端支持 SSH PTY 和 POSIX Shell，断开后不会自动恢复进程。

## 后续任务与建议下一步

接续 S4d 目录和文件查看。
