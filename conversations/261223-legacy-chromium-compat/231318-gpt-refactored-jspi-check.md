# 交接记录 — 231318 · gpt · refactored-jspi-check

## 继承的上下文

见 `conversations/261223-legacy-chromium-compat/231317-gpt-fixed-onnx-fallback-2.md`。启用 JSPI 后，部分低于默认支持版本的浏览器也可以运行 Linux 和 EasyTier，错误提示中的固定版本限制会误导用户。

## 本次完成的工作

- [x] 提取 JSPI API 存在性检测，供 EasyTier 的页面端、Worker 和后续启动引导复用。
- [x] 统一 EasyTier 的不可用状态和错误原因，保留 Linux 的挂起与恢复实测。
- [x] 调整测试，在启动完成后模拟缺少 JSPI，验证空闲节点仍报告不可用。

## 当前状态

| 文件 | 改动 |
| --- | --- |
| `src/shared/jspi.ts` | 判断 `WebAssembly.Suspending` 和 `WebAssembly.promising` 是否均可调用。 |
| `plugins/easytier/src/`、`src/worker/easytier/`、`src/worker/vm/boot.ts` | 复用探测并更新提示。 |
| `tests/unit/easytier.test.ts`、`tests/tailscale-remote.spec.ts` | 覆盖节点生命周期和缺少 JSPI 的状态。 |

隔离副本中 EasyTier 单测通过。Chrome 126、132、136、137 和本机 Chrome 的 EasyTier 延迟启动、停止及不支持状态用例通过。

## 待办

在启动引导中区分缺少接口与接口存在但不能正常恢复的情况。

## 关键决策

轻量探测用于决定是否提示开启选项及是否自动恢复节点。完整可用性由 unkernel 的实际挂起与恢复测试判断。

## 阻塞项

无。未验证企业管理策略对实验选项的限制。

## 建议下一步

接入启动弹窗和无需 JSPI 的聊天入口。
