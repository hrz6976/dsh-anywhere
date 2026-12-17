# 交接记录 — 171353 · gpt · added-headless-chromium

## 已有背景

用户希望 DSH 按需安装无头 Chromium，并通过镜像自带的 Edge.js 和 Python 调试网页。实验确认 Edge.js 无法从自己的文件系统启动 Linux 浏览器，直连 Linux 回环地址也会收到 ECONNREFUSED。

## 本次完成

- [x] 接入 `dsh-get chromium` 和命令首次使用时的自动安装，复用 Python、Fontconfig 和字体组件。
- [x] 构建 Chromium 158.0.8127.107、Puppeteer Core 26.2.0 和 websocket-client 1.9.2 的安装包。
- [x] 验证冷安装、重复安装、沙箱内的 Edge.js 页面点击、Python CDP 和命令行截图。手动验证中文渲染及 PDF 导出。

## 当前状态

| 文件 | 修改 |
| --- | --- |
| `scripts/pack-chromium.ts`、`scripts/chromium/` | 用 unkernel 提取 Alpine aarch64 运行库、打包客户端并管理浏览器进程 |
| `prebuilds/chromium.tar.gz.1`、`prebuilds/chromium.tar.gz.2` | 两个分片合成一个 145639790 字节的归档，SHA-256 为 `815142b6012e1316a414898e9452d608a0024eecd81cb28122f9f962bfe57b8c` |
| `scripts/pack-dist.ts`、`scripts/link-dist-assets.mjs`、`.github/workflows/ci.yml` | 生成安装清单，构建和 CI 恢复相同的发布包 |
| `src/worker/vm/package-install.ts`、`src/sw/sw.ts` | 准备共享依赖，按需下载 |
| `tests/vm-wasm-bridges.spec.ts`、`README.md` | 浏览器端到端测试及使用示例 |

`npm run prebuilds:chromium`、`npm run build`、`npm run prebuilds:check` 及 4 项相关单元测试通过。Chrome 下的 Playwright 用例 `install headless Chromium` 通过。已比对 CI 还原产物和本地构建的摘要。

## 待核实

1. 查看本次推送的 GitHub Actions 构建和部署结果。
2. 本地验证覆盖桌面 Chrome。尚未验证 iOS、WebKit 或真实外网网站。

## 关键决策

| 决策 | 理由 |
| --- | --- |
| Linux 以 guest 身份启动浏览器，每次使用独立配置目录 | 保留 Chromium 沙箱，避免跨任务共享浏览器状态 |
| Edge.js 使用 Puppeteer PipeTransport | 通过标准输入输出传输 CDP 消息，沿用内置 node，驱动临时放在可写工作区 |
| Python 使用回环 CDP 端点 | 由启动器提供临时的 CDP_URL 和 CDP_WS_URL |
| 仓库分两片存储，构建为单包 | 每片小于 GitHub 单文件大小限制，用户只需安装一个组件 |

## 阻碍

本地未跟踪的 `tests/unit/remote-transport.test.ts` 引用了缺失的模块和导出，导致全仓类型检查出现四个错误。该文件未包含在本提交中。仅排除它后，其余 183 个 TypeScript 文件检查通过。

## 建议下一步

发布后在全新工作区执行 `dsh-get chromium`，用 README 中的两种语言示例验证线上下载。
