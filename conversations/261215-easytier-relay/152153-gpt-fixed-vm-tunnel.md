# 交接记录 · GPT · 修复 EasyTier 与 Linux VM 的 IPv4 通信

## 继承的上下文

用户反馈浏览器能连上 EasyTier，VM 终端却无法通信。复现时发现 WASI 宿主丢弃 IP 包，前端还依赖第一次 TCP 或 UDP 操作猜测 DHCP 地址和 /24 掩码。

## 本次完成

- [x] 让 EasyTier WASI 在租约变化时发布完整 IPv4 CIDR，重建预编译文件。
- [x] 将 VM 的 IP 隧道接入独立的 EasyTier Worker，保留 SSH、Edge 的套接字接口。
- [x] 对断开连接、DHCP 换址和双向传包补充测试。

## 当前状态

| 文件 | 改动 |
| --- | --- |
| `patches/easytier.patch`、`prebuilds/easytier.wasm.gz` | 发布地址和掩码 |
| `patches/unkernel.patch`、`src/worker/vm/easytier-tunnel.ts` | 复用 RemoteTunnel 的地址重写和包分段逻辑 |
| `src/worker/easytier/` | 接入 WASM 的收发包接口和 VM 专用端口 |
| `.github/workflows/ci.yml` | 命中 Harness 缓存时也为其他子模块应用补丁 |

已通过类型检查、单元测试和构建。两个独立 Chrome 环境分别使用静态 /16 和 DHCP 地址，双向 ping、TCP 和 UDP 回显成功。本地断开中继后重连成功。未验证 iOS 实机。

## 后续任务

1. 接入共享中继和新连接表单，补充两台 VM 都使用 DHCP 的线上回归。

## 关键决策

保留最近的私网地址段，断线时让发往这个网段的包在 VM 内失败。Tailscale 和 Wisp 合成地址仍交给已有路由器判定。子模块改动由补丁文件维护，仓库的子模块版本保持不变。

## 阻塞项

无。

## 建议下一步

新检出代码时先执行 `npm run patch:upstream`，再执行 `npm run build`。
