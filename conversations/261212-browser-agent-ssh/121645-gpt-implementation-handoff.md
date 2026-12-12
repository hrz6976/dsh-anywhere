# 交接记录 — 121645 · GPT · test(ssh): verify relay changes, offline routes and fixture cleanup

## 继承的上下文

接续 8889ed2 和 0.3.0 分阶段方案。浏览器内运行 Harness，公网出口全局统一。组网节点有本地状态时默认自动恢复，用户明确停用优先。

## 本轮工作与决策

R9 使用两个监听地址计数。在第一台主机的终端打开时切换全局 Wisp，第二台主机新建连接并执行命令，旧连接继续回显。离线 EasyTier 子网、Tailscale 名称和重叠 IP 在启动 SSH Worker 前拒绝，公网连接为零。端口测试复现 go run 只杀父进程后子进程仍监听，改为测试服务读标准输入直到 EOF。已回收本轮残留进程。

## 当前状态与验证

构建 4884469fe6b6。Chrome 23 项联合回归通过。增强 R9 和服务回收后单独重跑 5 项 SSH 通过，包含 2 项新增测试。WebKit 的 iPhone 13 模拟配置通过启动、切换预设、离线资源共 3 项。100 项单测、6 项 Cloudflare、两个 Go 模块竞态测试、typecheck、prebuilds:check、构建、补丁正反向检查和 git diff --check 通过。SSH Wasm 重新编译仅 Go Build ID 和 VCS 版本时间元数据不同。

## 阻塞与限制

未跑全量 Playwright、真实模型账号、真实 Tailscale 控制面或两端 EasyTier 组网。SSH 夹具仅接受固定命令，终端回显和 Git Diff 由夹具模拟。SSH 任务不自动读取远端项目说明或同步附件，停止调用不会保证远端后台进程退出。Chat 草稿来源仅在预览时展示。上游依赖使用当前安装，未从全新克隆重装。S0 是已存在的升级，测试先于提交，未先于当时的实现。

## 后续任务与建议下一步

先按 N5 记录验证受控真实节点、出口、证书与取消，再决定是否开放该 HTTP 路径。另需在真实手机和有授权的私网 SSH 主机上复测启动、连接中断与恢复。

## 分阶段提交索引

从 ebc6f0d 开始，在本地 main 上顺序提交。点击阶段查看交接记录，用 `git show --stat <提交>` 查看文件范围。没有推送或部署。

| 阶段和交接文档 | 提交 | 结果 |
|---|---|---|
| [S0](121558-gpt-fixed-baseline.md) | 4ebbb01 | Harness dsh-v0.3.0-alpha.1，unkernel 8c60aa6，收录此前已完成的升级 |
| [S1](121604-gpt-refactored-chat-startup.md) | cc70081 | 默认 Chat，移除 Linux 预热和隐式探测 |
| [N1](121605-gpt-refactored-http-routes.md) | f8514e0 | 集中直连与代理规则 |
| [自动恢复](121605-gpt-fixed-mesh-startup.md) · [启动顺序](121610-gpt-mesh-boot.md) | 425e4b1、fd5e126 | 有记录的节点默认恢复，启动时先建立 UI 就绪信号 |
| [S2](121610-gpt-s2-task-draft.md) | 7e7a1c3 | Chat 转未发送的草稿，手动确认文字范围 |
| [N3](121611-gpt-n3-mesh-ports.md) | 42f6d22 | 两个 Worker 独立保留，各自按端口隔离流 |
| [N2](121614-gpt-n2-host-http.md) · [配置覆盖](121616-gpt-n2-profile.md) | e9855c2、3103447 | Host 统一路由，防止送达不明的 POST 自动重发 |
| [N4](121621-gpt-n4-egress.md) | 2a1ca1f | 全局出口保存后生效，失效时不换代理 |
| [S3](121621-gpt-s3-ssh-check.md) | e6dc825 | 测试 SSH 登录、主机指纹与目录 |
| [S4a](121626-gpt-s4a-ssh-workspaces.md) · [S4b](121631-gpt-ssh-agent.md) | 62db901、8903391 | 移除远端 DSH，按会话固定 SSH 目标，逐条审批 |
| [S4c](121633-gpt-ssh-terminal.md) · [S4d](121635-gpt-ssh-files.md) | 888f047、e995cf6 | 交互终端、目录、预览、隐藏本地面板 |
| [自动连接设置](121636-gpt-mesh-startup-settings.md) | 18ca4ee | 明确关闭后，临时连接也不会恢复自动启动 |
| [N5 实验](121638-gpt-easytier-https-probe.md) | 79636d2 | TLS 和流式传输验证，尚未开放浏览器 EasyTier HTTP |
| [工作区回归](121641-gpt-workspace-preset.md) | 8889ed2 | 选择目录保留预设，验证 SSH 草稿与取消 |
| R9 和本次总交接 | 本提交 | 跨 Wisp 的 SSH 连接、私网离线和测试服务清理 |

## 复验方式

按 README 的版本和构建流程准备依赖。在仓库根目录运行以下命令。Go 使用模块选定的 1.27.4，浏览器构建使用 Node 24.23.0。测试以模拟模型和本机回环服务运行，不需要真实密钥。

```sh
npm run typecheck
npm run prebuilds:check
npm run build
npm run test:unit
npm run test:cloudflare
(cd go/remote-core && go test -race ./...)
(cd go/ssh && go test -race ./...)
node tests/mesh-http-probe.mjs
E2E_PORT=4417 npx playwright test tests/e2e.spec.ts tests/tailscale-remote.spec.ts --project=chrome --workers=2 --trace=off --timeout=120000 -g 'Chat|SSH|published chat|wispAutoFallback|gitPermissions|gitTerminal| permissions$| terminal$| shellFeatures$| agent edits harness| boot$| persistence$| defaultWorkspace$'
E2E_PORT=4415 npx playwright test tests/e2e.spec.ts --project=webkit -g 'the browser bundle| boot$|published chat' --trace=off --timeout=75000
```

当升级子模块或切换提交时要同步对应的 patches 和预构建，重新编译受影响的上游包。只回退 R9 会移除验收和回收测试服务的修复。回退到 S4 之前将重新包含远端 DSH 路径。
