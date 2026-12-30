# 交接记录 — 301658 · gpt · updated-unkernel

## 已有背景

沿用[上次升级](../261223-dsh-unkernel-upgrade/231341-gpt-updated-unkernel.md)的版本管理方式。浏览器使用子模块里的宿主源码，从 npm 包中取 Wasm 内核。

## 本阶段工作

- [x] 将 `vendor/unkernel` 从 `0f20c07` 更新到 `3aa13b1`，同步 README 中的提交号。
- [x] 核对现有网络隧道补丁与新版本，并用已发布的 Wasm 验证新版宿主。

## 当前状态

`pnpm typecheck`、220 项磁盘、9p、网络与终端测试，以及 16 项指定内核的 API 测试通过。补丁可在新提交上重放。与新版 Harness 联测时，Chrome 的 Alpine 启动、文件持久化、离线重载和运行时探针均通过。

## 待验证项

推送后检查 GitHub Actions 的 Linux 构建和浏览器矩阵。未编译上游开发分支的 Wasm 内核。

## 关键决策

npm 与 GitHub Releases 上的最新内核仍为 `0.3.0-261211-8c60aa6`，保持此版本，沿用 `patches/unkernel.patch`。预构建输入摘要未变。

## 阻碍

本机 DNS 将 `example.com` 解析到保留地址。只在测试服务器上为该域名使用 DNS over HTTPS 后，网络测试通过，Wisp 仍拒绝访问链路本地地址。

## 建议下一步

跟踪同批 Harness 升级的 CI，确认生产构建使用固定的宿主与内核组合。
