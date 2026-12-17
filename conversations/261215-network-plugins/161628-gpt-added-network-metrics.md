# 交接记录 · EasyTier 与 Tailscale 网络状态

## 继承的上下文

延续[出口修复](161456-gpt-fixed-easytier-egress.md)与[双插件组网测试](161136-gpt-verified-mesh.md)。保留 EasyTier 当前版本、插件独立启停和用户指定的公网出口。用户希望优先显示常用指标，并精简设置页。

## 本次完成

- 公网出口使用分段选择器，仅显示当前出口的状态和操作。组网列表显示各自的虚拟地址和简短指标。查看[桌面截图](mesh-checks/network-settings.png)和[手机截图](mesh-checks/network-mobile.png)。
- EasyTier 从核心读取最低直连往返时间和访问 1.1.1.1 的出口。通过虚拟网络向该出口发送一次 ICMP 回显，另做 DNS 和 HTTP 检测。多出口测试中首选节点缺失，面板正确显示第二个节点。
- Tailscale 复用 netmap，显示在线设备数和所选出口节点的在线、离线、未知或不可用状态。在线信息不完整时显示设备总数。出口下线后仍能取消选择。

## 当前状态

| 文件 | 变更 |
| --- | --- |
| `patches/easytier.patch`、`prebuilds/easytier.wasm.gz` | 在固定的 d6a1b6d 上增加两个只读 WASI 导出，重新构建 WASM |
| `src/worker/easytier/` | 新增独立的指标查询与出口检测，区分内网和出口流量 |
| `src/page/mesh-plugins.ts`、`plugins/browser-workspace/src/` | 公网出口选择器和共享状态显示 |
| `plugins/easytier/src/`、`plugins/tailscale/src/client.tsx` | 插件提供各自的出口行和组网摘要 |
| `tests/unit/easytier.test.ts`、`tests/easytier-exit.spec.ts`、`tests/tailscale-remote.spec.ts` | 计数、超时、网络状态变化、真实 VM 出网和手机布局测试 |

本地 Chrome 同时连接临时 Tailscale 测试控制面、DERP 和 tsnet 节点，以及原生 EasyTier 出口。另用共享中继验证多出口、错误出口和无出口。VM 内网 HTTP 成功且出口计数为零，公网 HTTP 与 HTTPS 均成功，两个方向的计数都增长。测试服务已停止，未使用私人 tailnet。

构建、上游补丁正反向检查和 `git diff --check` 通过。排除下述缺件的独立测试后，项目类型检查通过，另对三个插件的 TSX 入口做了类型检查。共验证 139 个单测和 14 个 Chrome、WebKit 用例。并行执行时 ONNX 推理和插件重连各有一次超时，分别单独重跑通过。

## 后续任务

未测试真实 Tailscale 公网转发。所选出口的状态变化通过模拟 netmap 更新覆盖。

## 关键决策

- 只有选择 EasyTier 作为出口且网络设置可见时，才会自动检测公网。每次检测结束 30 秒后再测，可手动重试。通过内置解析器查询 example.com，向 1.1.1.1 发 HTTP HEAD 请求。探测目标受限可能导致检测失败。ICMP 被禁时隐藏出口延迟。
- 上下行速率按相邻采样的真实时间差计算。会话计数包含建立时选用出口的 TCP 和 UDP 应用数据，不含隧道开销、内网通信及检测流量。未执行占用带宽的测速。
- Tailscale 的出口在线状态仅表示控制面报告的节点状态。

## 阻塞项

工作区中另有未跟踪的 `tests/unit/remote-transport.test.ts`，引用缺失的 `src/page/remote-transport.ts` 和相关导出。未修改该文件。全仓类型检查和测试收集受其影响。

## 建议下一步

独立的远程传输实现就绪后，重新执行全量类型检查和单测。
