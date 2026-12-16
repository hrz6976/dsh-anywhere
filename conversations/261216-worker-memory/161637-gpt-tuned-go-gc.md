# 交接记录 — 161637-gpt-tuned-go-gc

## 继承背景

上一阶段见 [161635-gpt-isolated-office-fontconfig.md](./161635-gpt-isolated-office-fontconfig.md)。

## 本次完成

- [x] 设置两个 Go WASM 运行时的 GC 目标并重建两个发布包。

## 当前状态

涉及 `go/ssh/main_js.go`、`go/tailscale/main_js.go`、`go/ssh/memory_js_test.go`、`go/tailscale/memory_js_test.go`、`prebuilds/ssh.wasm.gz`、`prebuilds/tailscale.wasm.gz`。

原版两个 js/wasm 测试均返回默认值。新版本在 go_js_wasm_exec 下通过，npm run prebuilds:tailscale 和 prebuilds:ssh 成功。用 wasm_exec.js 实例化两个产物并核对工厂函数，启动线性内存分别为 16 和 6 MiB。

## 关键决策

GC 百分比选 50，Tailscale 与 SSH 的软限制分别为 48 和 24 MiB。软限制允许活跃工作集继续增长。页面每个 SSH 连接独占 Worker，close 已经直接 terminate。

## 待验证与阻塞

未连接真实远程节点压测吞吐。

## 下一步

处理 Tailscale 退出后的运行时回收。
