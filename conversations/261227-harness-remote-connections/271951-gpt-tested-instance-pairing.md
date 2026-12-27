# 交接记录 — 271951 · gpt · tested-instance-pairing

## 已有背景

连接方式见 [271951-gpt-clarified-instance-links.md](271951-gpt-clarified-instance-links.md)。已有界面测试没有启动完整的服务端。

## 本阶段工作

- [x] 在独立临时目录启动回环地址上的 `dsh web`，用两个浏览器上下文验证配对码、批准、书签重开和登录链接。

## 当前状态

`tests/instances-live.spec.ts` 退出时关闭服务并清理临时目录。`.github/workflows/ci.yml` 在编译 CLI 后运行真实配对测试。README 记录本地命令。

本地真实配对测试多次通过。专项回归通过 Chrome 39 项、WebKit 6 项，另有单元测试 197 项和 Cloudflare 测试 7 项通过。

## 待验证项

等待推送后的 Linux CI 和部署结果。

## 关键决策

常规浏览器分片没有上游 CLI 产物。将测试放进构建任务并检查 CLI 存在，关闭此用例的截图和跟踪以免记录登录链接。

## 阻碍

本地已验证，无须外部模型账号。

## 建议下一步

检查 GitHub Actions 的 Test pairing with dsh web 步骤及后续浏览器分片。
