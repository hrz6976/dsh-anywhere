# 交接记录 · 设置页默认网络选项

## 继承的上下文

见 [Tailscale 插件拆分](160615-gpt-extract-tailscale.md)。`9dd6df9` 将两个组网插件都设为默认关闭。[上次 CI](https://github.com/hrz6976/dsh-anywhere/actions/runs/49661217352) 的 Chrome 和 WebKit 在设置页等待「组网」出现时失败，部署跳过。

## 本次完成

更新设置页测试，检查默认「公网出口」包含「Wisp 代理服务器」，并检查「组网」区域不存在。

## 当前状态

| 文件 | 变更 |
| --- | --- |
| `tests/e2e.spec.ts` | 对齐新用户首次打开网络设置时的预期 |

本地运行 `npm test -- tests/e2e.spec.ts:825`，Chrome、WebKit 均通过。`npm run typecheck` 和 `npm run build` 通过。

## 后续任务

推送后检查 GitHub Actions 全部分片及部署结果。

## 关键决策

保留对启用插件后网络设置的独立测试，见 `tests/tailscale-remote.spec.ts`。本次只改测试，不改变默认开关。

## 阻塞项

无。

## 建议下一步

如默认开关再次调整，同步核对这两个测试文件对「组网」区域的预期。
