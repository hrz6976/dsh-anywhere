# 交接记录 — 131219 · GPT · simplified-mesh-startup

## 继承的上下文

接续 9d8b29e。按用户要求去掉 Tailscale、EasyTier 的自动连接设置，保留主动退出或断开的控制。

## 本轮工作

- [x] 先更新 Chrome 回归测试。旧构建在存在原开关关闭值时未启动已保存的 EasyTier。
- [x] 删除两行设置和 meshStartup 接口，启动时各读取一次保存的节点。未保存的网络不创建 Worker。
- [x] 手动断开 EasyTier 或退出 Tailscale 后，重载继续保持停止，手动重连恢复默认行为。

## 当前状态与验证

`npm run typecheck` 和 `npm run build` 通过。Chrome 4 项测试通过，覆盖旧开关值、停止和重连、无状态冷启动、设置界面与 EasyTier WASM。测试中模拟 Tailscale Worker 响应，不接入真实控制平面。

## 关键决策

移除原偏好中的独立禁用状态。仅在用户主动停止网络时保留停止标记。全局公网出口选择与组网启动各自独立。

## 阻塞

无。

## 后续任务与建议下一步

将 OpenCV 纳入 python-packages，验证首次导入与离线复用。
