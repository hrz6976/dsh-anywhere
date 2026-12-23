# 交接记录 — 231341 · gpt · updated-unkernel

## 继承的上下文

在 `70fd864` 的 Harness 0.3.0-rc.4 基础上升级浏览器 VM。上次更新见 `conversations/261217-upstream-updates/171143-gemini-updated-unkernel.md`。

## 本次完成

- [x] 同步上游 main 的 45 个提交，沿用可直接应用的 `patches/unkernel.patch`。
- [x] 联合检查两个新版的本地构建和浏览器行为。

## 当前状态

| 文件 | 变更 |
| --- | --- |
| `vendor/unkernel` | 源码从 `d972500` 更新到 `0f20c07` |
| `README.md` | 标明新版源码提交和实际使用的 Wasm 版本 |

上游补丁、预构建校验、类型检查、应用构建和 CI 资源链接均通过。176 项单元测试、7 项 Cloudflare 测试通过。浏览器回归包含 Chrome 103 项和 WebKit 39 项。两端各按条件跳过 3 项，其余 136 项经复验通过。

## 关键决策

npm 和 GitHub Releases 最新内核仍为 `0.3.0-261211-8c60aa6`。浏览器宿主使用新版源码，沿用已发布的 Wasm。预构建输入摘要保持不变。

Chrome 并行运行时 PWA 更新和 500 MiB 上传首次超时，自动重试成功。两项登录测试因系统 DNS 返回保留地址而失败。为本机 Playwright 测试服务器单独配置公网测试域名的 DNS over HTTPS 解析后，四项用单个 worker 禁用重试复验，全部一次通过。生产配置和 Wisp 地址检查未变。

## 后续任务与阻塞

本地无阻塞。下一步推送至 main 并跟进该提交的 GitHub Actions，核对构建、Go、Cloudflare、七个浏览器分片及部署结果。
