# 交接记录 · 修复 EasyTier 浏览器出站路由

## 继承的上下文

[诊断记录](161446-gpt-diagnosed-easytier-egress.md)显示 VM 内网可达，公网连接和 DNS 失败。用户要求优先采用上游已修复版本，否则保留现有版本，用本地补丁修复，测试通过后原子提交。

## 本次完成

保留子模块 `d6a1b6dc`。截至 2026-12-16，[最新正式版 v2.6.4](https://github.com/EasyTier/EasyTier/releases/tag/v2.6.4) 和 [v2.7.1 预发布版](https://github.com/EasyTier/EasyTier/releases/tag/v2.7.1) 均早于仓库固定提交。已核对 [nightly 7141ec4](https://github.com/EasyTier/EasyTier/blob/7141ec43d74b00729cacf019d8ada7f47531bcc6/easytier-core/src/instance/config.rs#L285-L289) 和主分支 [f7d6fc8 的配置处理](https://github.com/EasyTier/EasyTier/blob/f7d6fc8787a89407ea69a82c8570928bce96fc5f/easytier-core/src/instance/config.rs#L285-L289) 及 [WASI 初始化](https://github.com/EasyTier/EasyTier/blob/f7d6fc8787a89407ea69a82c8570928bce96fc5f/easytier-core/src/wasi/runtime.rs#L157-L165)，仍会过滤远端出口。

## 当前状态

| 文件 | 改动 |
| --- | --- |
| `patches/easytier.patch` | 仅让 OutboundOnly 模式保留远端 exit_nodes，继续关闭本机转发 |
| `prebuilds/easytier.wasm.gz` | 用项目脚本重编，已核对 dist 清单、文件字节及 SHA-256 前缀 `49e21826c5134b03` |
| `tests/easytier-exit.spec.ts` | 启动回环监听的原生出口，通过插件设置选择出口，在真实 Linux 终端运行 curl |

新用例先在旧版失败，修复后连续两次通过。两次构建的[网络设置截图](mesh-checks/exit-settings.png)逐字节相同。

| 终端请求 | [修复前](mesh-checks/exit-before.png) | [修复后](mesh-checks/exit-after.png) |
| --- | --- | --- |
| 出口节点的内网 HTTP | 200 | 200 |
| 公网 IPv4 | curl 7 | 301 |
| 域名 HTTPS | curl 28，解析超时 | 200 |

另用本地独立共享中继和 DHCP 验证新构建，正确出口下 curl 和 wget 可用。改成不存在的出口后，仅内网 HTTP 仍然可用。测试服务均已停止。

- 补丁正反向检查、`npm run patch:upstream`、`npm run prebuilds:easytier`、`npm run prebuilds:check`、`npm run typecheck` 和 `npm run build` 通过。
- 136 个项目单测、11 个 EasyTier 核心配置测试、7 个相关 Chrome 和 WebKit 用例通过。出口端到端测试仅运行于 Chrome。
- 在已构建的仓库中，设置 `DSH_EASYTIER_CORE` 指向支持 WebSocket 和 smoltcp 的原生 easytier-core，再执行 `npm test -- tests/easytier-exit.spec.ts --project=chrome`。本次使用 2.7.1。该测试需要可达公网和 DNS，未指定二进制时跳过。

## 后续任务

本次仅本地提交，未推送或部署。未在反馈者的网络中验证，未改 Tailscale 或浏览器页面 HTTP 逻辑。

## 关键决策

使用其他节点作为出口无需本机充当代理。保留现有本机代理和子网转发限制，其余模式的配置过滤规则不变。

## 阻塞项

无。

## 建议下一步

下一次升级上游时，先确认其保留出站客户端的远端出口，再用本用例判断能否删除此补丁。
