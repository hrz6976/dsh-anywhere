# 交接记录 · EasyTier 内网可达、VM 公网出口失效

## 继承的上下文

[上轮实验](161136-gpt-verified-mesh.md)未覆盖出口。用户反馈 Linux VM 中可以访问 EasyTier 内网 HTTP，选择 EasyTier 出口后无法访问公网。基于 `f69f952` 诊断。

## 本次完成

在本机用 EasyTier 2.7.1 启用出口、用户态协议栈和回环监听。Chrome 的 VM 通过静态 IP 直连复现，再用独立共享 WS 中继和 DHCP 复测。临时复制上游代码，只把构造 `PortablePeerManagerConfig` 时的出口列表改为保留 `config.get_exit_nodes()`。按项目特性重编 WASM，第二轮使用项目的 wasm-opt 选项。仅在测试浏览器替换 WASM。

## 当前状态

共享中继实验中，VM 地址为 `10.117.83.2/24`，出口为 `10.117.83.1`。三轮复用同一组中继和出口，分别使用独立浏览器上下文。

| VM 配置 | 内网 HTTP | curl 访问 http://1.1.1.1/ | curl 访问 https://example.com/ |
| --- | --- | --- | --- |
| 原版，出口 .1 | 200 | curl 7，连接失败 | curl 28，解析超时 |
| 临时版，出口 .1 | 200 | 301 | 200 |
| 临时版，错误出口 .252 | 200 | curl 7，连接失败 | curl 28，解析超时 |

临时版 wget 访问 http://example.com/ 成功。原版保留 EasyTier 内网，公网改用正式 Wisp 服务，内网 HTTP 200，公网 HTTPS 连续两次 200。开发机本地 Wisp 拒绝了 example.com，本机 DNS 将其解析为 198.18 网段的合成地址。

| 文件 | 定位 |
| --- | --- |
| `src/worker/easytier/protocol.ts:198` | 正确写入 exit_nodes |
| `plugins/browser-workspace/src/client.tsx:326` | 根据配置显示出口，未验证转发 |
| `scripts/build-easytier-wasm.ts:18` | 使用 wasm-host-tunnel-outbound |
| `vendor/easytier/easytier-core/src/wasi/runtime.rs:159` | 出站模式关闭本地代理并忽略不支持的配置 |
| `vendor/easytier/easytier-core/src/instance/config.rs:285` | 这两个条件同时成立时清空远端出口列表 |
| `vendor/easytier/easytier-core/src/peers/peer_manager.rs:2741` | 非内网目的地址需要从列表选择下一跳 |

## 后续任务

为 WASI 出站模式增加回归测试，保留远端出口并继续禁用本机转发。用 `patches/easytier.patch` 维护最小补丁，重建 WASM 并验证有效与无效出口、DNS、HTTP、HTTPS。上游已有测试要求其他不支持代理的宿主丢弃出口列表。

## 关键决策

本次只做诊断。临时修改用于验证因果关系，未修改正式代码、预构建或线上服务。测试服务已停止。

## 阻塞项

未检查反馈者设备的具体配置。浏览器端缺陷已独立复现。

## 建议下一步

临时保留 EasyTier 连接，将「设置 → 网络 → 公网出口」切回 Wisp。需要指定节点的公网地址时仍需修复 WASM。
