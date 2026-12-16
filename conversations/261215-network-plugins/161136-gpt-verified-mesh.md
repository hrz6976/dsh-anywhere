# 交接记录 · Tailscale 与 EasyTier 本地组网验证

## 继承的上下文

基于 `9dd6df9` 的两个实验性网络插件。本次用本地测试网络检查浏览器 VM 的数据收发、同时启用和重新连接，并替换官方图标。组网配置和登录身份只用于临时测试。

## 本次完成

三轮随机回显共 1029 次，TCP 492 次全部通过，UDP 537 次中 521 次通过、16 次超时。收到的回显均与发送的字节完全相同。[逐次记录](mesh-checks/echo.csv)包括随机种子、方向、目标、端口、载荷字节数、耗时和结果。

| 测试路径 | TCP | UDP | UDP 超时的条件 |
| --- | --- | --- | --- |
| VM A → 本地 tsnet 节点 | 164/164 | 169/179 | 10 次均为大于 1472 字节的载荷 |
| VM A ↔ VM B 经本地 EasyTier 中继 | 328/328 | 352/358 | 6 次均发生在双方完成路径 MTU 探测前，载荷为 1253 至 1472 字节 |

- 本地 Chrome 通过插件管理器启用插件。A 同时运行两个插件，B 只运行 EasyTier。使用仓库附带的 Tailscale 测试控制服务、DERP、tsnet 回显服务，以及 EasyTier 2.7.1 本机 WebSocket 中继。Tailscale 的测试证书指纹仅在临时浏览器中放行。未使用个人 tailnet。
- 三轮种子为 261216、261217 和 261218，按方向加 1、2、3 得到 Python 随机种子。分别从各自 4 个监听端口中随机选择目标，打乱长度、随机填充内容和分块写入 TCP。TCP 最大为 131073 字节，UDP 最大为 4096 字节。TCP 超时 5 秒，UDP 超时 1.4 秒。边界复测和重连检查单独统计。
- Tailscale 的虚拟 IPv4、MagicDNS 短名和完整域名都能连通。直接调用 Tailscale Worker 的 UDP 接口时 10 个测试长度全部通过，含 1473、1500、2048、4096 字节。同样 4 种长度从 VM 发起时全部超时。VM 的 eth0 MTU 为 1500，`vendor/unkernel/js/core/net.ts` 中的普通 socket 路径会丢弃 IPv4 分片。
- EasyTier 双端 DHCP 均成功。B 尚未启动 Linux 时，A 连续三轮共 6 次 ping 均无回应。B 启动后，6 次双向 ping 全部成功。仅启动插件并不会启动接收 IP 报文的沙箱。
- EasyTier 隧道 MTU 为 1280。另用 Linux 的 IP_MTU 读取双端路径变化。1252 字节 UDP 首次即成功。1253 字节首次发送后，A 的路径 MTU 从 1500 降到 1280。第二次发送时 B 收到报文，其回程 MTU 也降到 1280。第三次开始回显成功，随后 1300、1472、1500 和 4096 字节均成功。此表现与 `vendor/unkernel/js/core/net-tunnel.ts` 对禁止分片报文的处理一致。
- EasyTier 两次停用后均中断，重新启用后均恢复，另一条 Tailscale 连接仍可用。停用 Tailscale 也未影响 EasyTier。最初的测试控制服务对每次注册都要求预授权密钥，在该配置下重启观察到 NoState。改用本地交互授权后，首次登录、停用再启用和刷新页面均保留同一个虚拟 IPv4，三次均通过 MagicDNS TCP 回显。

## 当前状态

| 文件 | 结果 |
| --- | --- |
| `plugins/tailscale/icon.svg` | 与[上游系统托盘图标](https://github.com/tailscale/tailscale/blob/1780eabbda8083e9a28aadf78912dce4ad215b76/client/systray/tailscale.svg)逐字节相同。[查看插件列表截图](mesh-checks/tailscale.png) |
| `plugins/easytier/icon.png`、`plugins/easytier/package.json` | 使用[上游网页图标](https://github.com/EasyTier/EasyTier/blob/d6a1b6dc5cd66d6fba2771df81a75519587085f5/easytier-web/frontend/public/easytier.png)，与桌面版 128×128 PNG 相同。已移除临时 SVG。[查看插件列表截图](mesh-checks/easytier.png) |
| `tests/e2e.spec.ts` | 修正上次 CI 的旧断言。两个插件默认关闭时仅显示 Wisp，隐藏组网区域。 |

本地构建、类型检查通过。Chrome 网络和 SSH 用例与 Chrome、WebKit 的设置页测试合计 12 项通过。已关闭本次测试服务，清理临时密钥文件。此次未调整运行时网络逻辑。

## 后续任务

若需支持更大的 UDP 载荷，分别处理普通 VM 路径的 IPv4 分片和 EasyTier 虚拟路由的初始 MTU。公网控制服务、跨设备真实网络及出口节点未纳入此次本地实验。

## 关键决策

保持测试网络隔离，使用本地回显逐字节验证传输。观察到的超时率仅描述此组刻意覆盖包长边界的样本。

## 阻塞项

无。测试已结束。

## 建议下一步

排查用户反馈时先确认收包端的 Linux VM 已启动。UDP 可先用 1200 字节或更小的载荷排除分片影响。

> 后续更新 · 表中的图标和截图记录的是组网实验时的版本。用户随后要求对齐图标尺寸和配色，最终资源及列表截图见 [图标调整记录](161332-gpt-aligned-icons.md)。设置页回归测试见 [测试修正记录](161327-gpt-fixed-settings.md)。
