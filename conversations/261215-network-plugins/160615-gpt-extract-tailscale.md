# 交接记录 · Tailscale 实验性插件

## 继承的上下文
上一阶段 a89e2d8 完成 EasyTier 插件和共享生命周期。本阶段按用户要求完成 Tailscale 拆分，两个插件统一推送。

## 本次完成
- Tailscale 的登录、Exit Node、在线设备快速添加 SSH、Worker 和身份恢复由独立的内置实验性插件管理。
- 页面启动不再提前附带组网端口。插件停用时清理 Worker、端口和关联的 SSH 连接，保留配置与登录数据。清空浏览器数据仍会处理停用的插件。
- 默认只显示 Wisp。两个插件可以同时启用，也能单独关闭。停用正在使用的公网出口后需要手动切换。SSH 主机编辑和沙箱命令提示已更新。

## 当前状态
| 路径 | 内容 |
| --- | --- |
| plugins/tailscale/ | 可选套件、节点控制器和设置界面 |
| plugins/browser-workspace/src/ | 插件订阅、出口状态、SSH 主机编辑 |
| src/page/、src/shared/protocol.ts、src/worker/main.ts | 运行时注册、注销和路由选择 |
| src/worker/vm/tailscale-command.ts | 提示插件入口 |
| scripts/pack-dist.ts、tsdown.config.ts、patches/deepseek-harness.patch | 组网插件打包和实验性标记 |
| tests/tailscale-remote.spec.ts、tests/easytier-relay.spec.ts、tests/unit/tailscale-command.test.ts | 插件独立启停、WASM 释放和运行中 VM 的断线重连 |

验证结果
- 实现前，默认关闭断言和沙箱命令的入口提示断言均失败。
- npm run patch:upstream、prebuilds:check、typecheck、build 通过。额外使用上游 React 和 Cordis 声明对三个插件客户端做了 TypeScript 检查，结果通过。
- npm run test:unit 全部 29 个文件、136 个测试通过，已排除前一阶段的休眠超时。
- Chrome 网络及 SSH 共 11 个用例通过，包含真实 Tailscale WASM 启动和关闭、模拟已保存身份、两台 VM 通过共享 WSS 中继完成 DHCP、双向 ping、TCP 与 UDP 回显。补充验证了一台运行中的 VM 关闭插件后 ping 失败、重新启用后恢复通信。会话恢复插件的关闭状态回归也通过。

## 后续任务
关注推送触发的 CI。真实 Tailscale 账号授权、跨设备 MagicDNS 和 Exit Node 端到端没有验证。

## 关键决策
启用状态由现有插件管理器持久化。关闭插件不调用 logout，用户执行退出或断开后仍保持暂停自动连接。对已选择但停用的出口保留原选择并提示用户切换。

## 阻塞项
无。Tailscale 实际 WASM 测试使用回环控制地址，未接入个人 tailnet。上游独立聚合类型检查仍有上一阶段记录的既有测试桩问题。

## 建议下一步
实际登录验证可使用专用测试 tailnet，分别检查在线节点、SSH 和出口切换。
