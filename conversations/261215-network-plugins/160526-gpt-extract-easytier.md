# 交接记录 · EasyTier 实验性插件

## 继承的上下文
用户要求把 EasyTier、Tailscale 拆为两个可独立启停的实验性插件并提交推送。上一轮已上线共享 WSS 中继。本阶段处理 EasyTier 和两者共享的生命周期。

## 本次完成
- 将 EasyTier 的设置、保存后恢复、Worker 创建和关闭交给内置可选包。插件默认关闭，保留已有配置和手动断开标志。
- 插件停用后撤销宿主、Linux 和 Edge 的端口，终止关联 SSH 连接，记录 DHCP 网段供离线路由判断。
- 将设置行抽成共享组件，网络出口和 SSH 编辑框随插件注册变化。用户已选的出口停用时提示显式切换。

## 当前状态
| 路径 | 内容 |
| --- | --- |
| plugins/easytier/ | 套件、双语说明、设置面板和节点 |
| plugins/browser-workspace/src/ | 网络注册订阅、共用设置界面 |
| src/page/mesh-*.ts、bootstrap.ts、ssh.ts | 注册、启动和连接清理 |
| src/worker/main.ts、vm/guest-network.ts | 撤销端口和保留私网路由 |
| scripts/pack-dist.ts、tsdown.config.ts、patches/deepseek-harness.patch | 打包可选插件并标记为实验性 |
| tests/network-plugins.ts、tailscale-remote.spec.ts、easytier-relay.spec.ts | 通过真实插件面板操作 |

旧实现先在默认关闭断言上失败。根项目构建、类型检查、补丁检查、47 个网络单测通过。Chrome 分组验证 8 个工作区用例通过。线上双 VM DHCP、双向 ping 和 TCP、UDP 回显通过一次。随后整理 DHCP 离线状态读取，复跑时本机时钟多次跳过约 15 分钟，线上用例和全量单测出现超时。额外运行上游聚合类型检查时 log-sink.spec.ts 的 HostContext 模拟对象缺少 effect，未修改无关上游测试。

## 后续任务
以相同生命周期拆分 Tailscale，验证双插件和默认关闭界面。复跑全量单测和中继。

## 关键决策
沿用官方可选套件、实验性标记和 Cordis effect 清理，无额外插件开关。保留最后一个 DHCP 网段以阻止离线请求误走公网。

## 阻塞项
无实现阻塞。长时间测试受本机休眠影响。

## 建议下一步
完成 Tailscale 拆分后统一推送并检查 CI。
