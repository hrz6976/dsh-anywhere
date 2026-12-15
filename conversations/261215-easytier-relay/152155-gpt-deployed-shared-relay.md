# 交接记录 · GPT · 接入 EasyTier 共享中继

## 继承的上下文

见 [VM 隧道修复](152153-gpt-fixed-vm-tunnel.md)。用户希望解决浏览器不信任自签名 WSS 证书的问题，并让多个设备只需相同的网络名称和密钥即可加入。

## 本次完成

- [x] 复用 CloudFront 的中继入口，在 Lightsail 上部署独立的 EasyTier 服务，设置开机启动、连接数和资源限制。
- [x] 默认使用 `wss://web.dpsk.dev/_relay/easytier`，保留自定义 WebSocket 节点和静态 IPv4。界面分别显示等待中继、等待地址和已连接。
- [x] 使用两个独立的浏览器环境和 macOS 原生 EasyTier 验证互通，补充可选的真实中继测试。

## 当前状态

| 文件 | 改动 |
| --- | --- |
| `deploy/easytier/` | systemd 服务、网关转发、部署与回滚说明 |
| `src/worker/easytier/protocol.ts` | 默认中继和网络密钥校验 |
| `plugins/browser-workspace/src/client.tsx` | 简化入网表单，提供中继地址复制和连接状态 |
| `tests/easytier-relay.spec.ts` | 两台 VM 自动分配地址、双向 ping、TCP 和 UDP 回显 |

`npm run typecheck`、`npm run build`、`npm run prebuilds:check` 和 136 项单元测试通过。提交前再次运行 9 项 EasyTier 单元测试及 8 项 Chrome 网络和 SSH 端到端测试，全部通过。公网 Wisp 的附加回归在本机默认 DNS 下因保留地址失败，独立进程使用 DNS over HTTPS 后通过。线上 Wisp 可用。未做多用户压力测试。

## 后续任务

1. 发布后用新浏览器配置检查网络设置和更新后的 WASM 是否同时生效。
2. 需要复测时，构建后运行 `DSH_TEST_EASYTIER=1 npm test -- tests/easytier-relay.spec.ts --project=chrome`。

## 关键决策

用户只需记住一个可信 WSS 地址。TLS 在 CloudFront 终止，沿用 HTTP 回源，客户端保持 EasyTier 加密。共享中继不承担公网出口。同网设备可以访问 VM 中对外监听的服务。

## 阻塞项

无。

## 建议下一步

观察 CI 和部署结果，定期检查共享中继流量。
