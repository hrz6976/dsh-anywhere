# 交接记录 — 161638-gpt-released-tailscale-worker

## 继承背景

上一阶段见 [161637-gpt-tuned-go-gc.md](./161637-gpt-tuned-go-gc.md)。

## 本次完成

- [x] 登出和重置后回收旧节点、流、锁及 Worker，允许下次连接重新创建。src/page/mesh-plugins.ts 只暂存了 Tailscale 重置入口。

## 当前状态

涉及 `src/page/mesh-worker.ts`、`plugins/tailscale/src/node.ts`、`src/worker/tailscale/worker.ts`、`tests/unit/tailscale-idle.test.ts`。

新增两条路径原版均失败。更新后 8 个网络测试文件共 39 项通过。类型检查只有基线问题。

## 关键决策

登出保留配置且先 flush，重置清空存储。旧信号终止关联 SSH，新信号允许再次登录。

## 待验证与阻塞

真实控制面登录及跨标签锁未实测。

## 下一步

在发布目录拆分 LibreOffice 并验证实际编译。
