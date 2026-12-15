# 交接记录 — 151542 · GPT · iOS 本地 Wisp 支持 UDP

## 继承的上下文

iPhone 的 Linux 虚拟机原本只能通过本地中继拨出 TCP。

## 本轮工作与当前状态

- [x] 更新 `ios/dial.go`、`ios/wisp.go`、`ios/DSHApp.swift` 及对应测试和 README，增加 UDP 流、空闲回收和 `--check-udp` 调试入口。

## 关键决策

保留系统解析和公网地址检查。UDP 拥塞时丢弃单个数据报，避免拆包或拖慢其他连接。显式指定 DNS 服务器仅用于主动运行的 UDP 诊断。

## 验证结果

`cd ios && go test -count=1 -race ./...` 通过。当前工作区的 `npm run build:ios` 也已通过。

## 未验证项、阻塞与下一步

没有在实体手机上跑 UDP 诊断。需要真机确认时可使用 `--check-runtime --check-udp` 查看退出码。
